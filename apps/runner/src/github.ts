import { spawn } from "node:child_process";
import { createSign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Repository } from "@buildmoot/db";

export interface GitHubApp {
  clientId: string;
  privateKey: string;
  url: string;
  apiUrl: string;
}

/** GitHub no longer lets Buildmoot read this repository. */
export class RepositoryUnavailable extends Error {}
/** GitHub does not let Buildmoot do this in the repository. */
export class PermissionMissing extends Error {}

const base64 = (value: string) => Buffer.from(value).toString("base64url");

/** Proves to GitHub, for a few minutes, that this is the app. */
function appToken({ clientId, privateKey }: GitHubApp): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: clientId, iat: now - 60, exp: now + 300 };
  const text = `${base64('{"alg":"RS256","typ":"JWT"}')}.${base64(JSON.stringify(claims))}`;
  return `${text}.${createSign("RSA-SHA256").update(text).sign(privateKey, "base64url")}`;
}

interface GitOptions {
  env?: Record<string, string>;
  input?: string | Buffer;
}
export interface OpenRepository {
  /** Runs Git in a copy that has the history and no files. Returns what it prints. */
  git: (args: string[], options?: GitOptions) => Promise<string>;
  /** Asks GitHub's API. */
  call: (method: string, route: string, body?: object) => Promise<Response>;
  /** For other files. Deleted afterwards. */
  folder: string;
  /** The repository's name now. */
  fullName: string;
  /** The default branch. */
  branch: string;
}

/**
 * Saves the default branch, with its history, as a Git bundle: a single file that holds only commits.
 * The credential for it can only read. `use` gets the file's path.
 */
export function withRepositoryBundle<T>(
  app: GitHubApp,
  repository: Repository,
  signal: AbortSignal,
  use: (file: string, branch: string) => Promise<T>,
): Promise<T> {
  const permissions = { contents: "read" } as const;
  return withRepository(app, repository, permissions, signal, async (open) => {
    const { git, folder, branch } = open;
    const file = path.join(folder, "repository.bundle");
    await git(["bundle", "create", "--quiet", file, `refs/heads/${branch}`]);
    return use(file, branch);
  });
}

/**
 * Copies the default branch of a repository, with its history. No files are checked out here, so
 * nothing in the repository can affect the runner. Everything is deleted afterwards, and the
 * credential is revoked. It works for this one repository, and only for what `permissions` says.
 */
export async function withRepository<T>(
  app: GitHubApp,
  repository: Repository,
  permissions: Record<string, "read" | "write">,
  signal: AbortSignal,
  use: (open: OpenRepository) => Promise<T>,
): Promise<T> {
  const call = (method: string, route: string, token: string, body?: object) =>
    fetch(app.apiUrl + route, {
      method,
      headers: { authorization: `Bearer ${token}`, "user-agent": "buildmoot" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.any([
        // Revoking must still happen when the work was stopped.
        ...(method === "DELETE" ? [] : [signal]),
        AbortSignal.timeout(20_000),
      ]),
    });

  const grant = await call(
    "POST",
    `/app/installations/${repository.installationId}/access_tokens`,
    appToken(app),
    {
      repository_ids: [repository.githubId],
      permissions,
    },
  );
  if (grant.status === 422 && /permission/i.test(await grant.clone().text()))
    throw new PermissionMissing();
  if ([403, 404, 422].includes(grant.status)) throw new RepositoryUnavailable();
  if (!grant.ok)
    throw new Error(`GitHub refused a repository token: ${grant.status}`);
  const { token } = (await grant.json()) as { token: string };

  const folder = await mkdtemp(path.join(tmpdir(), "buildmoot-"));
  try {
    // The repository may have been renamed since it was connected. Its number stays the same.
    const found = await call(
      "GET",
      `/repositories/${repository.githubId}`,
      token,
    );
    if (found.status === 404) throw new RepositoryUnavailable();
    if (!found.ok)
      throw new Error(
        `GitHub did not describe the repository: ${found.status}`,
      );
    const { full_name: fullName, default_branch: branch } =
      (await found.json()) as Record<"full_name" | "default_branch", string>;

    const run = (args: string[], options?: GitOptions) =>
      runGit(app, token, args, signal, options);
    const clone = path.join(folder, "clone.git");
    const from = `${app.url}/${fullName}.git`;
    await run([
      "clone",
      "--bare",
      "--single-branch",
      `--branch=${branch}`,
      "--",
      from,
      clone,
    ]);
    return await use({
      git: (args, options) => run(["-C", clone, ...args], options),
      call: (method, route, body) => call(method, route, token, body),
      ...{ folder, fullName, branch },
    });
  } finally {
    await call("DELETE", "/installation/token", token).catch(() => {}); // it also ends by itself in an hour
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Runs Git with this one credential, ignoring any settings or saved passwords of the person running it. */
async function runGit(
  app: GitHubApp,
  token: string,
  args: string[],
  signal: AbortSignal,
  { env = {}, input = "" }: GitOptions = {},
): Promise<string> {
  const { PATH, Path, SystemRoot, TEMP, TMP } = process.env;
  const login = Buffer.from(`x-access-token:${token}`).toString("base64");
  // Passed in the environment, because other programs can see a command's arguments.
  const settings = [
    [`http.${app.url}/.extraHeader`, `Authorization: Basic ${login}`],
    ["http.followRedirects", "false"],
    ["credential.helper", ""],
  ];
  const child = spawn("git", args, {
    env: {
      ...{ PATH: PATH ?? Path, SystemRoot, TEMP, TMP },
      ...{
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
      GIT_CONFIG_COUNT: String(settings.length),
      ...Object.fromEntries(
        settings.flatMap(([key, value], i) => [
          [`GIT_CONFIG_KEY_${i}`, key],
          [`GIT_CONFIG_VALUE_${i}`, value],
        ]),
      ),
      ...env,
    },
    stdio: "pipe",
    signal,
  });
  child.stdin.on("error", () => {}); // it may end without reading everything
  child.stdin.end(input);
  let output = "";
  child.stdout
    .setEncoding("utf8")
    .on("data", (text: string) => (output += text));
  let errors = "";
  child.stderr
    .setEncoding("utf8")
    .on("data", (text: string) => (errors += text));
  const code = await new Promise((resolve, reject) =>
    child.on("error", reject).on("close", resolve),
  );
  if (code !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${errors.slice(-1000)}`);
  return output;
}
