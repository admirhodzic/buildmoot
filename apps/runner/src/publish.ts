import path from "node:path";
import type { PublicationJob, PublicationResult } from "@buildmoot/db";
import { reportError } from "@buildmoot/shared";
import {
  PermissionMissing,
  RepositoryUnavailable,
  withRepository,
  type GitHubApp,
  type OpenRepository,
} from "./github.ts";

/** Why there is no pull request, in words for the people in the session. */
class Problem extends Error {}

/** Marks the commits that Buildmoot made. Addresses that end in .invalid belong to nobody. */
const EMAIL = "noreply@buildmoot.invalid";

interface PullRequest {
  number: number;
  html_url: string;
  state: "open" | "closed";
  head: { ref: string };
}

/**
 * Puts the approved changes on GitHub as one commit, and opens a pull request or adds to the one the
 * session has open. This happens in the runner and never in a sandbox. The code is not checked out or
 * run here. Can be repeated after a crash: it finds what is already there. Never throws.
 */
export async function publish(
  job: PublicationJob,
  app: GitHubApp | null,
  stop: AbortSignal,
): Promise<PublicationResult> {
  if (!app)
    return {
      problem:
        "This server has no GitHub App key, so it cannot open pull requests.",
    };
  const timeUp = AbortSignal.timeout(5 * 60_000);
  const signal = AbortSignal.any([stop, timeUp]);
  try {
    return await withRepository(
      app,
      job,
      { contents: "write", pull_requests: "write" },
      signal,
      (repository) => put(job, repository, app.url),
    );
  } catch (error) {
    if (stop.aborted)
      return { problem: "The runner stopped. You can try again." };
    if (timeUp.aborted)
      return { problem: "GitHub took too long. You can try again." };
    if (error instanceof Problem) return { problem: error.message };
    if (error instanceof PermissionMissing)
      return {
        problem:
          "Buildmoot may not write to this repository yet. On GitHub, its app needs read and write access to Contents and Pull requests, and the repository's owner has to accept that. Then try again.",
      };
    if (error instanceof RepositoryUnavailable)
      return {
        problem:
          "Buildmoot can no longer reach this repository. Check its access on GitHub.",
      };
    reportError("runner", error, { publication: job.id });
    return {
      problem: "Something went wrong with GitHub. You can try again.",
    };
  }
}

async function put(
  job: PublicationJob,
  repository: OpenRepository,
  gitHubUrl: string,
): Promise<PublicationResult> {
  const { git, call, folder, fullName, branch: base } = repository;
  const { commit: start, patch, title } = job;
  const { branch, open } = await findBranch(job, repository);
  const isThere = (commit: string) =>
    git(["cat-file", "-e", `${commit}^{commit}`]).then(
      () => true,
      () => false,
    );
  if (!(await isThere(start)))
    await git(["fetch", "--quiet", "origin", start]).catch(() => {
      throw new Problem(
        "The commit that this session started from is no longer on GitHub.",
      );
    });

  // The approved changes, exactly as they were shown, on top of the commit they were compared with.
  const env = { GIT_INDEX_FILE: path.join(folder, "index") };
  await git(["read-tree", start], { env });
  await git(["apply", "--cached", "--whitespace=nowarn"], {
    env,
    input: patch,
  });
  const tree = (await git(["write-tree"], { env })).trim();

  const ref = `refs/heads/${branch}`;
  const head = (await git(["ls-remote", "origin", ref])).split("\t")[0]!;
  if (head) {
    await git(["fetch", "--quiet", "origin", head]);
    const range = [`${start}..${head}`];
    const emails = await git(["log", "--format=%ce", ...range]);
    // The commit replaces what is on the branch, so anything that others added would be lost.
    if (!emails.split("\n").every((e) => e === "" || e === EMAIL))
      throw new Problem(
        `Someone else has changed the branch ${branch} on GitHub, so Buildmoot did not touch it. Merge or close its pull request, then try again to open a new one.`,
      );
  }
  const headTree = head && (await git(["rev-parse", `${head}^{tree}`])).trim();
  if (tree !== headTree) {
    const message = `${title}\n\nApproved by ${job.approvedBy} in Buildmoot.\nSession: ${job.sessionUrl}\n`;
    const [name, date] = ["Buildmoot", new Date().toISOString()];
    const commit = await git(["commit-tree", tree, "-p", head || start], {
      input: message,
      env: {
        ...{ GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: EMAIL },
        ...{ GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: EMAIL },
        ...{ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      },
    });
    // Without force, so GitHub refuses it if someone changed the branch at this moment.
    await git(["push", "--quiet", "origin", `${commit.trim()}:${ref}`]).catch(
      (error: Error) => {
        throw explainPush(error);
      },
    );
  }

  const result = ({ html_url: url, number }: PullRequest, isNew: boolean) => {
    if (!url.startsWith(`${gitHubUrl}/`))
      throw new Error("GitHub gave an unexpected address");
    return { url, number, isNew };
  };
  if (open) return result(open, false);
  const body = `Claude made these changes in a [Buildmoot session](${job.sessionUrl}).

- **Reviewed and approved by:** ${job.approvedBy}
- **Participants:** ${[...job.participants, "Claude"].join(", ")}
`;
  const made = await call("POST", `/repos/${fullName}/pulls`, {
    ...{ title, body, head: branch, base },
  });
  if (made.status === 403) throw new PermissionMissing();
  if (!made.ok)
    throw new Error(
      `GitHub did not open the pull request: ${made.status} ${(await made.text()).slice(0, 500)}`,
    );
  return result((await made.json()) as PullRequest, true);
}

/** A session has one branch. Once its pull request is merged or closed, the next one gets a new branch. */
async function findBranch(
  { sessionId }: PublicationJob,
  { call, fullName }: OpenRepository,
): Promise<{ branch: string; open: PullRequest | undefined }> {
  const name = `buildmoot/${sessionId.replaceAll("-", "").slice(0, 12)}`;
  const owner = fullName.split("/")[0]!;
  for (let n = 1; n <= 50; n++) {
    const branch = n === 1 ? name : `${name}-${n}`;
    const query = new URLSearchParams({
      ...{ state: "all", head: `${owner}:${branch}`, per_page: "100" },
    });
    const found = await call("GET", `/repos/${fullName}/pulls?${query}`);
    if (found.status === 403) throw new PermissionMissing();
    if (!found.ok)
      throw new Error(`GitHub did not list pull requests: ${found.status}`);
    const all = ((await found.json()) as PullRequest[]).filter(
      (p) => p.head.ref === branch,
    );
    const open = all.find((p) => p.state === "open");
    if (open || !all.length) return { branch, open };
  }
  throw new Problem("This session has too many pull requests already.");
}

function explainPush(error: Error): Error {
  const text = error.message;
  if (/workflow/i.test(text))
    return new Problem(
      "The changes touch a GitHub Actions workflow in .github/workflows. Buildmoot may not change those, because they can run with the repository's secrets. Ask Claude to leave them out, or apply the patch yourself.",
    );
  if (/\b403\b|Permission to .* denied|Write access/i.test(text))
    return new PermissionMissing();
  if (/\[rejected\]|\[remote rejected\]/.test(text))
    return new Problem(
      "GitHub refused the branch, for example because of a rule in the repository or because someone changed the branch at the same moment. You can try again.",
    );
  return error;
}
