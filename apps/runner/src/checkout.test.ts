import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import {
  createFakeGitHub,
  FAKE_APP,
  FAKE_REPOSITORIES,
  INSTALLATION,
} from "../../server/src/fake-github.ts";
import { runCheckout } from "./checkout.ts";
import { dockerProblem } from "./docker.ts";
import {
  RepositoryUnavailable,
  withRepositoryBundle,
  type GitHubApp,
} from "./github.ts";

async function setup(t: TestContext) {
  const fake = createFakeGitHub("http://localhost:5173/auth/github/callback");
  t.after(fake.close);
  fake.server.listen(0, "127.0.0.1");
  await once(fake.server, "listening");
  const url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
  const app: GitHubApp = {
    clientId: FAKE_APP.clientId,
    privateKey: fake.privateKey,
    url,
    apiUrl: url,
  };
  const repository = (index: number) => ({
    githubId: FAKE_REPOSITORIES[index]!.id,
    installationId: INSTALLATION,
    fullName: "old/name", // renamed since it was connected
    defaultBranch: "old-default",
  });
  return { fake, app, repository };
}
const signal = new AbortController().signal;

test("a private repository becomes a bundle without its credential, which is then revoked", async (t) => {
  const { fake, app, repository } = await setup(t);
  let bundle = "";
  await withRepositoryBundle(
    app,
    repository(0),
    signal,
    async (file, branch) => {
      bundle = file;
      assert.equal(branch, "main");
      const heads = execFileSync("git", ["bundle", "list-heads", file], {
        encoding: "utf8",
      });
      assert.equal(heads.trim(), `${fake.commit} refs/heads/main`);
      const [token] = fake.tokens.keys();
      assert.ok(!readFileSync(file).includes(token!));
      // It can only read, so it could not push even while it works.
      const push = spawn("git", [
        ...["-C", fake.bare, "push"],
        `${app.url.replace("//", `//x-access-token:${token}@`)}/ana/private-app.git`,
        "main:refs/heads/agent",
      ]);
      let refused = "";
      push.stderr.on("data", (text) => (refused += text));
      assert.notEqual((await once(push, "close"))[0], 0);
      assert.match(refused, /403/);
    },
  );
  assert.ok(!existsSync(bundle));
  assert.deepEqual(
    [...fake.tokens.values()],
    [
      {
        ...{ repositories: [FAKE_REPOSITORIES[0]!.id], revoked: true },
        canWrite: false,
      },
    ],
  );
});

test("a repository that was not chosen cannot be read, and neither can any after removal", async (t) => {
  const { fake, app, repository } = await setup(t);
  const open = (index: number) =>
    withRepositoryBundle(app, repository(index), signal, async () =>
      assert.fail("opened"),
    );
  await assert.rejects(open(2), RepositoryUnavailable);
  fake.installed = false;
  await assert.rejects(open(0), RepositoryUnavailable);
});

test("a checkout says what went wrong and always removes its sandbox", async (t) => {
  const { app, repository } = await setup(t);
  let removed = 0;
  const job = { ...repository(0), id: "job", setupCommand: "setup" };
  const check = (setupCode: number, use: GitHubApp | null = app, index = 0) =>
    runCheckout(
      { ...job, ...repository(index) },
      {
        app: use,
        allow: [],
        minutes: 1,
        stop: signal,
        createSandbox: async () => ({
          name: "test",
          model: { url: "", token: "" },
          start: () => assert.fail("a checkout has no agent"),
          async exec(script, { input, onOutput } = {}) {
            input?.stream.resume();
            if (input) await once(input.stream, "close");
            onOutput?.(
              script === "setup" ? "x".repeat(100_000) : "a".repeat(40),
            );
            return script === "setup" ? setupCode : 0;
          },
          remove: async () => void removed++,
        }),
      },
    );
  const good = await check(0);
  assert.deepEqual(
    [good.status, good.commit, good.output.length],
    ["ready", "a".repeat(40), 65536],
  );
  assert.match((await check(3)).problem!, /exit code 3/);
  assert.match((await check(0, app, 2)).problem!, /can no longer read/);
  assert.equal(removed, 3);
  assert.match((await check(0, null)).problem!, /no GitHub App key/);
});

test("Docker versions with the address-lookup leak are recognised", () => {
  for (const v of ["20.10.13", "23.0.10", "25.0.4"])
    assert.match(dockerProblem(v)!, /leak/);
  for (const v of ["23.0.11", "25.0.5", "26.0.0", "28.1.1"])
    assert.equal(dockerProblem(v), null);
});

test("the credential is revoked even when the work is stopped halfway", async (t) => {
  const { fake, app, repository } = await setup(t);
  const stop = new AbortController();
  const work = withRepositoryBundle(
    app,
    repository(0),
    stop.signal,
    async () => {
      stop.abort();
      throw new Error("stopped");
    },
  );
  await assert.rejects(work, /stopped/);
  assert.deepEqual(
    [...fake.tokens.values()].map((x) => x.revoked),
    [true],
  );
});
