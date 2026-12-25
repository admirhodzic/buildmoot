// Stands in for GitHub, for tests and for development without a registered app.
// It is as strict as GitHub about codes, addresses, PKCE and what each credential can reach.
// Run it with `npm run dev:fake-github`.
import { execFileSync, spawn } from "node:child_process";
import {
  createHash,
  createVerify,
  generateKeyPairSync,
  randomUUID,
} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const FAKE_APP = {
  clientId: "fake-app",
  clientSecret: "fake-app-only",
  appName: "fake-app",
};
// Negative, so that they can never match a real GitHub account.
export const FAKE_ACCOUNTS: Record<string, number> = {
  ana: -1,
  ben: -2,
  eve: -3,
};
export const INSTALLATION = -10;
/** The app is installed on the first two only. Ana can write to the first and third, and read the second. */
export const FAKE_REPOSITORIES = [
  {
    id: -100,
    name: "ana/private-app",
    installed: true,
    writers: ["ana"],
    readers: ["ana"],
  },
  {
    id: -101,
    name: "ana/read-only",
    installed: true,
    writers: [],
    readers: ["ana"],
  },
  {
    id: -102,
    name: "ana/not-chosen",
    installed: false,
    writers: ["ana"],
    readers: ["ana"],
  },
];

interface Grant {
  repositories: number[];
  revoked: boolean;
  canWrite: boolean;
}
export interface FakePull {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  head: { ref: string };
  base: { ref: string };
  html_url: string;
}
const READ = '{"contents":"read"}';
const WRITE = '{"contents":"write","pull_requests":"write"}';
/** GitHub refuses these from an app without the permission "workflows". */
const HOOK = `#!/bin/sh
while read old new ref; do
  if git log --format= --name-only "$new" --not --all | grep -q '^.github/workflows/'; then
    echo "refusing to allow a GitHub App to create or update workflow without \`workflows\` permission" >&2
    exit 1
  fi
done
`;

export interface FakeGitHub {
  server: Server;
  /** The app's private key, as GitHub would let you download it. */
  privateKey: string;
  /** Every repository credential handed out, and whether it still works. */
  tokens: Map<string, Grant>;
  installed: boolean;
  /** Whether the app was given write access. */
  canWrite: boolean;
  pulls: FakePull[];
  /** The repository's folder on this computer. */
  bare: string;
  close: () => void;
}

/** A small Node project with a dependency, so that its setup command has something to do. */
function createRepository(folder: string) {
  const work = path.join(folder, "work");
  mkdirSync(work);
  const write = (name: string, text: string) =>
    writeFileSync(path.join(work, name), text);
  write(
    "package.json",
    '{\n  "name": "private-app",\n  "private": true,\n  "dependencies": { "is-odd": "3.0.1" }\n}\n',
  );
  write("secret-plan.txt", "Only invited people should read this.\n");
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Ana", "-c", "user.email=ana@example.com", ...args],
      {
        cwd: work,
        env,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
  git("init", "--initial-branch=main");
  git("add", ".");
  git("commit", "--message=First version");
  git("clone", "--bare", ".", "../repository.git");
  git("-C", "../repository.git", "update-server-info");
  git("-C", "../repository.git", "config", "http.receivepack", "true");
  writeFileSync(path.join(folder, "repository.git/hooks/pre-receive"), HOOK, {
    mode: 0o755,
  });
  return {
    bare: path.join(folder, "repository.git"),
    commit: String(git("rev-parse", "HEAD")).trim(),
  };
}

export function createFakeGitHub(
  callback: string,
): FakeGitHub & { commit: string } {
  const folder = mkdtempSync(path.join(tmpdir(), "buildmoot-github-"));
  const { bare, commit } = createRepository(folder);
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const codes = new Map<string, { login: string; challenge: string }>();
  const people = new Map<string, string>();
  const fake = {
    commit,
    privateKey: privateKey.export({ type: "pkcs1", format: "pem" }) as string,
    tokens: new Map<string, Grant>(),
    installed: true,
    canWrite: true,
    pulls: [] as FakePull[],
    bare,
    close: () => {
      fake.server.close();
      rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
    },
    server: undefined as unknown as Server,
  };

  const describe = (r: (typeof FAKE_REPOSITORIES)[number], login?: string) => ({
    id: r.id,
    full_name: r.name,
    default_branch: "main",
    archived: false,
    permissions: {
      pull: true,
      push: login ? r.writers.includes(login) : false,
    },
  });
  const isApp = (request: IncomingMessage) => {
    const [head = "", claims = "", signature = ""] = bearer(request).split(".");
    const verify = createVerify("RSA-SHA256").update(`${head}.${claims}`);
    if (!verify.verify(publicKey, signature, "base64url")) return false;
    const { iss, iat, exp } = JSON.parse(
      String(Buffer.from(claims, "base64url")),
    );
    return (
      iss === FAKE_APP.clientId && exp > Date.now() / 1000 && exp - iat <= 600
    );
  };

  fake.server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://fake");
    const q = url.searchParams;
    const route = `${request.method} ${url.pathname}`;
    const json = (value: object, status = 200) =>
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(value));
    const page = (body: string) =>
      response
        .writeHead(200, { "content-type": "text/html" })
        .end(`<h1>Stand-in for GitHub</h1>${body}`);

    if (route === "GET /login/oauth/authorize") {
      const challenge = q.get("code_challenge");
      if (
        q.get("client_id") !== FAKE_APP.clientId ||
        q.get("redirect_uri") !== callback ||
        q.get("code_challenge_method") !== "S256" ||
        !challenge
      ) {
        return json({ error: "bad request" }, 400);
      }
      const back = (extra: Record<string, string>) =>
        `${callback}?${new URLSearchParams({ ...extra, state: q.get("state") ?? "" })}`;
      const links = Object.keys(FAKE_ACCOUNTS).map((login) => {
        const code = randomUUID();
        codes.set(code, { login, challenge });
        return `<p><a href="${back({ code })}">Continue as ${login}</a></p>`;
      });
      return page(
        `${links.join("")}<p><a href="${back({ error: "access_denied" })}">Cancel</a></p>`,
      );
    }
    if (route === "POST /login/oauth/access_token") {
      const form = new URLSearchParams(await read(request));
      const grant = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      const verifier = createHash("sha256")
        .update(form.get("code_verifier") ?? "")
        .digest("base64url");
      if (
        !grant ||
        grant.challenge !== verifier ||
        form.get("client_id") !== FAKE_APP.clientId ||
        form.get("client_secret") !== FAKE_APP.clientSecret ||
        form.get("redirect_uri") !== callback
      ) {
        return json({ error: "bad_verification_code" }); // GitHub also answers 200 here
      }
      const token = randomUUID();
      people.set(token, grant.login);
      return json({ access_token: token, token_type: "bearer" });
    }
    if (url.pathname === `/apps/${FAKE_APP.appName}/installations/new`) {
      const next = callback.replace(
        "/callback",
        `/repositories?installation_id=${INSTALLATION}`,
      );
      return page(
        `<p><a href="${next}">Install on ana/private-app and ana/read-only</a></p>`,
      );
    }

    // Asked as a person.
    const login = people.get(bearer(request));
    if (route === "GET /user") {
      return login
        ? json({ id: FAKE_ACCOUNTS[login], login })
        : json({ message: "Bad credentials" }, 401);
    }
    if (url.pathname.startsWith("/user/") && !login)
      return json({ message: "Bad credentials" }, 401);
    const visible = FAKE_REPOSITORIES.filter(
      (r) => fake.installed && r.installed && r.readers.includes(login ?? ""),
    );
    if (route === "GET /user/installations") {
      return json({
        installations: visible.length ? [{ id: INSTALLATION }] : [],
      });
    }
    if (route === `GET /user/installations/${INSTALLATION}/repositories`) {
      return json({ repositories: visible.map((r) => describe(r, login)) });
    }

    // Asked as the app.
    if (route === `POST /app/installations/${INSTALLATION}/access_tokens`) {
      if (!isApp(request)) return json({ message: "Bad credentials" }, 401);
      if (!fake.installed) return json({ message: "Not Found" }, 404);
      const { repository_ids: ids = [], permissions } = JSON.parse(
        await read(request),
      );
      const allowed = (id: number) =>
        FAKE_REPOSITORIES.some((r) => r.id === id && r.installed);
      const wanted = JSON.stringify(permissions);
      if (!ids.length || !ids.every(allowed) || ![READ, WRITE].includes(wanted))
        return json({ message: "Unprocessable" }, 422);
      const canWrite = wanted === WRITE;
      if (canWrite && !fake.canWrite) {
        const message =
          "The permissions requested are not granted to this installation.";
        return json({ message }, 422);
      }
      const token = `ghs_${randomUUID()}`;
      fake.tokens.set(token, { repositories: ids, revoked: false, canWrite });
      return json({ token }, 201);
    }

    // Asked with a repository credential. Git sends it as a password.
    const basic = String(
      Buffer.from(request.headers.authorization?.split(" ")[1] ?? "", "base64"),
    );
    const grant =
      fake.tokens.get(bearer(request)) ??
      fake.tokens.get(basic.replace(/^x-access-token:/, ""));
    const reaches = (id: number) =>
      Boolean(grant && !grant.revoked && grant.repositories.includes(id));
    if (route === "DELETE /installation/token") {
      if (grant) grant.revoked = true;
      return response.writeHead(204).end();
    }
    const byId = FAKE_REPOSITORIES.find(
      (r) => route === `GET /repositories/${r.id}`,
    );
    if (byId && reaches(byId.id)) return json(describe(byId));

    const listed = url.pathname.match(
      /^\/repos\/([\w-]+\/[\w-]+)\/pulls$/,
    )?.[1];
    const home = FAKE_REPOSITORIES.find((r) => r.name === listed);
    if (home && reaches(home.id) && grant!.canWrite) {
      if (request.method === "GET") {
        const head = q.get("head")?.split(":")[1];
        return json(
          fake.pulls.filter(
            (p) =>
              p.head.ref === head &&
              (q.get("state") === "all" || p.state === "open"),
          ),
        );
      }
      const { title, body, head, base } = JSON.parse(await read(request));
      const isThere = existsSync(path.join(bare, "refs/heads", head));
      const isTaken = fake.pulls.some(
        (p) => p.head.ref === head && p.state === "open",
      );
      if (!title || base !== "main" || !isThere || isTaken)
        return json({ message: "Validation Failed" }, 422);
      const number = fake.pulls.length + 1;
      const html_url = `http://${request.headers.host}/${home.name}/pull/${number}`;
      const pull: FakePull = {
        ...{ number, title, body, state: "open", html_url },
        ...{ head: { ref: head }, base: { ref: base } },
      };
      fake.pulls.push(pull);
      return json(pull, 201);
    }
    const [, changedIn, changedNumber] =
      url.pathname.match(/^\/repos\/([\w-]+\/[\w-]+)\/pulls\/(\d+)$/) ?? [];
    const changed = fake.pulls.find((p) => p.number === Number(changedNumber));
    const its = FAKE_REPOSITORIES.find((r) => r.name === changedIn);
    if (request.method === "PATCH" && changed && its && reaches(its.id)) {
      if (!grant!.canWrite) return json({ message: "Forbidden" }, 403);
      changed.body = JSON.parse(await read(request)).body;
      return json(changed);
    }
    const shown = fake.pulls.find(
      (p) => url.pathname === new URL(p.html_url).pathname,
    );
    if (shown) {
      const plain = (s: string) =>
        s.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
      return page(
        `<h2>${plain(shown.title)} #${shown.number}</h2><p>${shown.head.ref} → main</p><pre>${plain(shown.body)}</pre>`,
      );
    }
    const [, name, file] =
      url.pathname.match(/^\/([\w-]+\/[\w-]+)\.git\/([\w./-]+)$/) ?? [];
    const repository = FAKE_REPOSITORIES.find((r) => r.name === name);
    if (repository && file && !file.includes("..")) {
      if (!reaches(repository.id)) {
        return response
          .writeHead(401, { "www-authenticate": 'Basic realm="GitHub"' })
          .end();
      }
      if (
        q.get("service") === "git-receive-pack" ||
        file === "git-receive-pack"
      ) {
        if (!grant!.canWrite) return response.writeHead(403).end();
        return receive(request, response, bare, file);
      }
      const full = path.join(bare, file);
      return existsSync(full)
        ? response.writeHead(200).end(readFileSync(full))
        : response.writeHead(404).end();
    }

    const person = url.pathname.match(/^\/users\/([\w-]+)$/)?.[1];
    if (person && person in FAKE_ACCOUNTS)
      return json({ id: FAKE_ACCOUNTS[person], login: person });
    return json({ message: "Not Found" }, 404);
  });
  return fake;
}

/** Lets Git take a push, as a web server would. */
function receive(
  request: IncomingMessage,
  response: ServerResponse,
  bare: string,
  file: string,
) {
  const { headers, method, url } = request;
  const backend = spawn("git", ["http-backend"], {
    env: {
      ...process.env,
      ...{ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      ...{ GIT_PROJECT_ROOT: bare, GIT_HTTP_EXPORT_ALL: "1" },
      ...{ PATH_INFO: `/${file}`, REQUEST_METHOD: method },
      QUERY_STRING: new URL(url!, "http://fake").search.slice(1),
      CONTENT_TYPE: headers["content-type"] ?? "",
      HTTP_CONTENT_ENCODING: headers["content-encoding"] ?? "",
      REMOTE_USER: "app",
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  backend.stdin.on("error", () => {});
  request.pipe(backend.stdin);
  const chunks: Buffer[] = [];
  backend.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  backend.on("close", () => {
    execFileSync("git", ["-C", bare, "update-server-info"]);
    const all = Buffer.concat(chunks);
    const end = all.indexOf("\r\n\r\n");
    const lines = String(all.subarray(0, end)).split("\r\n");
    const given = Object.fromEntries(lines.map((l) => l.split(": ")));
    const { Status = "200", ...rest } = given as Record<string, string>;
    response.writeHead(parseInt(Status), rest).end(all.subarray(end + 4));
  });
}

const bearer = (request: IncomingMessage) =>
  request.headers.authorization?.match(/^Bearer (.*)$/)?.[1] ?? "";
async function read(request: IncomingMessage) {
  let text = "";
  for await (const chunk of request) text += chunk;
  return text;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const fake = createFakeGitHub("http://localhost:5173/auth/github/callback");
  writeFileSync("fake-github.pem", fake.privateKey);
  process.once("SIGINT", () => {
    fake.close();
    process.exit();
  });
  fake.server.listen(3200, "127.0.0.1", () =>
    console.log(
      "Stand-in for GitHub on http://127.0.0.1:3200, with its key in fake-github.pem",
    ),
  );
}
