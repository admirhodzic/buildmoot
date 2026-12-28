import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import {
  claimMerge,
  claimPublication,
  claimRun,
  finishMerge,
  finishRun,
  invite,
  migrate,
  removePerson,
} from "@buildmoot/db";
import {
  addProject,
  createTestDatabase,
  testVault,
} from "@buildmoot/db/testing";
import { createApp } from "./app.ts";
import type { Config } from "./config.ts";
import {
  createFakeGitHub,
  FAKE_ACCOUNTS,
  FAKE_APP,
  FAKE_REPOSITORIES,
} from "./fake-github.ts";

const GOOD_KEY = "sk-ant-test-0123456789-good";
const GOOD_OPENAI_KEY = "sk-test-0123456789-fine";

/** Stands in for Anthropic and OpenAI, and accepts one key of each. */
async function createFakeAnthropic(t: TestContext) {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    const key = String(
      request.headers["x-api-key"] ??
        request.headers.authorization?.replace("Bearer ", ""),
    );
    asked.push(`${request.method} ${request.url} ${key}`);
    if (key.endsWith("busy")) response.writeHead(529).end();
    else if (key.endsWith("moved"))
      response.writeHead(302, { location: "/elsewhere" }).end();
    else {
      const isGood = [GOOD_KEY, GOOD_OPENAI_KEY].includes(key);
      response.writeHead(isGood ? 200 : 401).end("{}");
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  return { asked, url: `http://127.0.0.1:${port}` };
}

async function setup(
  t: TestContext,
  publicUrl = "http://localhost:5173",
  changes: Partial<Config> = {},
) {
  const anthropic = await createFakeAnthropic(t);
  const { pool, drop } = await createTestDatabase();
  const fake = createFakeGitHub(`${publicUrl}/auth/github/callback`);
  fake.server.listen(0, "127.0.0.1");
  await once(fake.server, "listening");
  const url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
  const reports: unknown[][] = [];
  const app = createApp(
    pool,
    {
      publicUrl,
      github: { ...FAKE_APP, url, apiUrl: url },
      vault: testVault,
      urlOf: () => anthropic.url,
      ...changes,
    },
    (...a) => void reports.push(a),
  );
  t.after(async () => {
    await app.close();
    fake.close();
    await drop();
  });
  await migrate(pool);

  /** A browser with its own cookies. */
  const browser = () => {
    const cookies: Record<string, string> = {};
    const send = async (
      method: "GET" | "POST" | "PUT" | "DELETE",
      path: string,
      payload?: object,
      headers = {},
    ) => {
      const r = await app.inject({
        method,
        url: path,
        payload,
        cookies,
        headers,
      });
      for (const c of r.cookies) {
        if (c.maxAge === 0 || (c.expires && c.expires.getTime() === 0))
          delete cookies[c.name];
        else cookies[c.name] = c.value;
      }
      return r;
    };
    /** Goes to GitHub and returns the address it sends the browser back to. */
    const visitGitHub = async (choice: string, path = "/auth/github") => {
      const start = await send("GET", path);
      const page = await (await fetch(start.headers.location as string)).text();
      const link = page.match(
        new RegExp(`href="([^"]+)">(?:Continue as )?${choice}<`),
      )![1]!;
      return link.replace(publicUrl, "");
    };
    const signIn = async (login: string) =>
      (await send("GET", await visitGitHub(login))).headers.location;
    /** Asks GitHub which repositories this person can choose. */
    const findRepositories = async (login: string) =>
      (await send("GET", await visitGitHub(login, "/auth/github/repositories")))
        .headers.location;
    return { cookies, send, visitGitHub, signIn, findRepositories };
  };
  const account = (login: string) => ({ id: FAKE_ACCOUNTS[login]!, login });
  return { pool, reports, browser, account, asked: anthropic.asked };
}

test("an invited person can sign in and out, and an uninvited one cannot enter", async (t) => {
  const { pool, browser, account } = await setup(t);
  await invite(pool, "Team", account("ana"));
  const [ana, eve] = [browser(), browser()];
  assert.equal((await ana.send("GET", "/api/me")).statusCode, 401);

  assert.equal(await ana.signIn("ana"), "/");
  const me = (await ana.send("GET", "/api/me")).json();
  assert.equal(me.login, "ana");
  assert.equal(me.workspaces[0].role, "admin");

  assert.equal(await eve.signIn("eve"), "/?signin=not-invited");
  assert.deepEqual(eve.cookies, {});
  assert.equal((await eve.send("GET", "/api/me")).statusCode, 401);

  const stolen = { ...ana.cookies };
  assert.equal((await ana.send("POST", "/auth/sign-out")).statusCode, 204);
  assert.deepEqual(ana.cookies, {});
  Object.assign(ana.cookies, stolen); // the old cookie no longer works
  assert.equal((await ana.send("GET", "/api/me")).statusCode, 401);
});

test("a sign-in must finish in the browser that started it, and only once", async (t) => {
  const { pool, browser, account, reports } = await setup(t);
  await invite(pool, "Team", account("ana"));
  const [ana, other] = [browser(), browser()];
  const back = await ana.visitGitHub("ana");
  assert.equal(
    (await other.send("GET", back)).headers.location,
    "/?signin=expired",
  );
  await other.visitGitHub("ben");
  assert.equal(
    (await other.send("GET", back)).headers.location,
    "/?signin=expired",
  );
  assert.equal((await ana.send("GET", back)).headers.location, "/");
  assert.equal(
    (await ana.send("GET", back)).headers.location,
    "/?signin=expired",
  );

  assert.equal(await browser().signIn("Cancel"), "/?signin=cancelled");
  // A code from another attempt is refused by GitHub, because its PKCE proof does not match.
  const code = new URL(
    await ana.visitGitHub("ana"),
    "http://x",
  ).searchParams.get("code")!;
  const own = new URL(await other.visitGitHub("ana"), "http://x");
  own.searchParams.set("code", code);
  const r = await other.send("GET", own.pathname + own.search);
  assert.equal(r.headers.location, "/?signin=failed");
  assert.equal(reports.length, 1);
});

test("one workspace cannot reach another's data through the API", async (t) => {
  const { pool, browser, account } = await setup(t);
  await invite(pool, "Ana's", account("ana"));
  await invite(pool, "Ben's", account("ben"));
  const [ana, ben, nobody] = [browser(), browser(), browser()];
  await ana.signIn("ana");
  await ben.signIn("ben");
  const { workspaces } = (await ana.send("GET", "/api/me")).json();
  const list = `/api/workspaces/${workspaces[0].id}/sessions`;
  const sessionId = randomUUID();
  const events = `/api/sessions/${sessionId}/events`;
  const messages = `/api/sessions/${sessionId}/messages`;
  const goal = { sessionId, key: "1", goal: "Secret" };
  assert.equal((await ana.send("POST", list, goal)).statusCode, 200);
  const chat = { sessionId: randomUUID(), key: "1", goal: "" };
  assert.equal((await ana.send("POST", list, chat)).statusCode, 200);
  assert.equal(
    (await ana.send("POST", messages, { key: "2", text: "hi" })).json().seq,
    2,
  );
  assert.equal(
    (await ana.send("GET", `${events}?after=1`)).json()[0].payload.text,
    "hi",
  );
  assert.equal(
    (await ana.send("POST", messages, { key: "2", text: "other" })).statusCode,
    409,
  );

  assert.deepEqual((await ben.send("GET", list)).json(), []);
  const another = { ...goal, sessionId: randomUUID() };
  const missing = await ben.send("GET", `/api/sessions/${randomUUID()}/events`);
  for (const r of [
    await ben.send("GET", events),
    await ben.send("POST", messages, { key: "3", text: "hi" }),
    await ben.send("POST", list, another),
  ]) {
    assert.equal(r.statusCode, 404);
    assert.equal(r.body, missing.body); // gives no hint that the session exists
  }
  for (const [method, path, body] of [
    ["GET", list],
    ["GET", events],
    ["POST", list, another],
    ["POST", messages, { key: "4", text: "hi" }],
  ] as const) {
    assert.equal((await nobody.send(method, path, body)).statusCode, 401);
  }
  assert.equal((await ana.send("GET", events)).json().length, 2);

  await removePerson(pool, "Ana's", FAKE_ACCOUNTS.ana!);
  assert.equal((await ana.send("GET", events)).statusCode, 404);
});

test("other sites cannot make changes, and cookies are locked down over HTTPS", async (t) => {
  const { pool, browser, account } = await setup(t, "https://buildmoot.test");
  await invite(pool, "Team", account("ana"));
  const ana = browser();
  const start = await ana.send("GET", "/auth/github");
  assert.match(
    String(start.headers["set-cookie"]),
    /^__Host-.*HttpOnly; Secure; SameSite=Lax/,
  );
  await ana.signIn("ana");
  const from = (origin: string) =>
    ana.send("POST", "/auth/sign-out", undefined, { origin });
  assert.equal((await from("https://evil.test")).statusCode, 403);
  assert.equal((await ana.send("GET", "/api/me")).statusCode, 200);
  assert.equal((await from("https://buildmoot.test")).statusCode, 204);
});

test("an admin can connect only repositories that GitHub lets them write to", async (t) => {
  const { pool, browser, account } = await setup(t);
  for (const login of ["ana", "ben"])
    await invite(pool, "Team", account(login));
  await invite(pool, "Eve's", account("eve"));
  const [ana, ben, eve] = [browser(), browser(), browser()];
  await ana.signIn("ana");
  await ben.signIn("ben");
  await eve.signIn("eve");
  const workspace = (await ana.send("GET", "/api/me")).json().workspaces[0].id;
  const projects = `/api/workspaces/${workspace}/projects`;
  const [writable, readable, notChosen] = FAKE_REPOSITORIES.map((r) => r.id);

  assert.equal(await browser().findRepositories("ana"), "/?signin=expired"); // not signed in
  assert.equal(await ana.findRepositories("eve"), "/?signin=other-account");
  assert.equal(await ana.findRepositories("ana"), "/?repositories=ready");
  await ben.findRepositories("ben");
  await eve.findRepositories("eve");
  const { choices, installUrl } = (
    await ana.send("GET", "/api/repositories")
  ).json();
  assert.deepEqual(choices, [
    { githubId: writable, fullName: "ana/private-app" },
  ]);
  assert.match(installUrl, /\/apps\/fake-app\/installations\/new$/);
  assert.deepEqual(
    (await eve.send("GET", "/api/repositories")).json().choices,
    [],
  );

  for (const [who, githubId] of [
    [ana, readable],
    [ana, notChosen],
    [ben, writable], // an editor, and GitHub did not list it for them
    [eve, writable],
  ] as const) {
    assert.equal(
      (await who.send("POST", projects, { githubId })).statusCode,
      who === ben ? 403 : 404,
    );
  }
  assert.equal(
    (await ana.send("POST", projects, { githubId: writable })).statusCode,
    204,
  );
  assert.equal(
    (await ana.send("POST", projects, { githubId: writable })).statusCode,
    204,
  );
  const [project, ...others] = (await ben.send("GET", projects)).json();
  assert.equal(project.fullName, "ana/private-app");
  assert.equal(others.length, 0);

  // Editors can use the project, and not change it. Nobody else can see it.
  const path = `/api/projects/${project.id}`;
  const command = {
    ...{ setupCommand: "npm install", checkCommand: "npm test" },
    autoReview: false,
    instructions: "",
  };
  assert.equal((await ben.send("PUT", path, command)).statusCode, 403);
  assert.equal((await ben.send("DELETE", path)).statusCode, 403);
  assert.equal((await ben.send("POST", `${path}/checkouts`)).statusCode, 202);
  assert.deepEqual((await eve.send("GET", projects)).json(), []);
  for (const [method, url] of [
    ["PUT", path],
    ["DELETE", path],
    ["POST", `${path}/checkouts`],
  ] as const) {
    const payload = method === "PUT" ? command : undefined;
    assert.equal((await eve.send(method, url, payload)).statusCode, 404);
    assert.equal((await browser().send(method, url, payload)).statusCode, 401);
  }
  assert.equal((await ana.send("PUT", path, command)).statusCode, 204);
  const saved = (await ana.send("GET", projects)).json()[0];
  assert.deepEqual({ ...saved, ...command }, saved);
  assert.equal((await ana.send("DELETE", path)).statusCode, 204);
  assert.deepEqual((await ana.send("GET", projects)).json(), []);
});

test("an admin stores a key that Anthropic accepts, and it never comes back out", async (t) => {
  const { pool, browser, account, reports, asked } = await setup(t);
  for (const login of ["ana", "ben"])
    await invite(pool, "Team", account(login));
  await invite(pool, "Eve's", account("eve"));
  const [ana, ben, eve] = [browser(), browser(), browser()];
  await ana.signIn("ana");
  await ben.signIn("ben");
  await eve.signIn("eve");
  const { id } = (await ana.send("GET", "/api/me")).json().workspaces[0];
  const path = `/api/workspaces/${id}`;
  const put = (who: typeof ana, key: string) =>
    who.send("PUT", `${path}/keys/anthropic`, { key });

  for (const [who, status] of [
    [ben, 403],
    [eve, 404],
    [browser(), 401],
  ] as const) {
    assert.equal((await put(who, GOOD_KEY)).statusCode, status);
    assert.equal(
      (await who.send("DELETE", `${path}/keys/anthropic`)).statusCode,
      status,
    );
    const limit = { limit: 10_000 };
    const r = await who.send("PUT", `${path}/run-limit`, limit);
    assert.equal(r.statusCode, status);
  }
  assert.equal(asked.length, 0); // others cannot use this to try out keys
  assert.equal((await eve.send("GET", `${path}/spending`)).statusCode, 404);

  assert.equal((await put(ana, "short")).statusCode, 400);
  const wrong = await put(ana, "sk-ant-test-0123456789-wrong");
  assert.equal(wrong.statusCode, 422);
  assert.match(wrong.json().error, /did not accept/);
  for (const ending of ["busy", "moved"])
    assert.equal(
      (await put(ana, `sk-ant-test-0123456789-${ending}`)).statusCode,
      503,
    );
  assert.ok(!asked.some((x) => x.includes("elsewhere")));
  const read = async () => (await ben.send("GET", `${path}/spending`)).json();
  assert.deepEqual((await read()).keys, []);

  assert.equal((await put(ana, GOOD_KEY)).statusCode, 204);
  const {
    keys: [key],
    runLimit,
    canStoreKeys,
  } = await read();
  assert.deepEqual([key.hint, key.addedBy], ["good", "ana"]);
  assert.deepEqual([runLimit, canStoreKeys], [5_000_000, true]);
  assert.ok(!JSON.stringify([key, reports]).includes("0123456789"));

  const setLimit = async (limit: number) =>
    (await ana.send("PUT", `${path}/run-limit`, { limit })).statusCode;
  for (const limit of [0, 9999, 10_001, 1_000_010_000, 0.5])
    assert.equal(await setLimit(limit), 400);
  assert.equal(await setLimit(20_000), 204);
  assert.equal((await read()).runLimit, 20_000);
  assert.equal(
    (await ana.send("DELETE", `${path}/keys/anthropic`)).statusCode,
    204,
  );
  assert.deepEqual((await read()).keys, []);
});

test("an admin stores a key for each provider, and neither provider sees the other's", async (t) => {
  const { pool, browser, account, asked } = await setup(t);
  await invite(pool, "Team", account("ana"));
  const ana = browser();
  await ana.signIn("ana");
  const { id } = (await ana.send("GET", "/api/me")).json().workspaces[0];
  const path = `/api/workspaces/${id}`;
  const put = (provider: string, key: string) =>
    ana.send("PUT", `${path}/keys/${provider}`, { key });
  const hints = async () =>
    (await ana.send("GET", `${path}/spending`))
      .json()
      .keys.map((k: { provider: string; hint: string }) => [
        k.provider,
        k.hint,
      ]);

  const mixedUp = await put("openai", GOOD_KEY);
  assert.equal(mixedUp.statusCode, 422);
  assert.match(mixedUp.json().error, /looks like an Anthropic key/);
  assert.equal((await put("anthropic", GOOD_OPENAI_KEY)).statusCode, 422);
  assert.equal((await put("other", GOOD_OPENAI_KEY)).statusCode, 400);
  assert.deepEqual(asked, []);

  const wrong = await put("openai", "sk-test-0123456789-wrong");
  assert.equal(wrong.json().error, "OpenAI did not accept this key");
  assert.equal((await put("openai", GOOD_OPENAI_KEY)).statusCode, 204);
  assert.equal((await put("anthropic", GOOD_KEY)).statusCode, 204);
  assert.deepEqual(asked.slice(1), [
    `POST /v1/responses/input_tokens ${GOOD_OPENAI_KEY}`,
    `GET /v1/models?limit=1 ${GOOD_KEY}`,
  ]);
  assert.deepEqual(await hints(), [
    ["anthropic", "good"],
    ["openai", "fine"],
  ]);
  await ana.send("DELETE", `${path}/keys/anthropic`);
  assert.deepEqual(await hints(), [["openai", "fine"]]);
});

test("an admin sets up agents and their models through the API, and others only see them", async (t) => {
  const { pool, browser, account, asked } = await setup(t);
  for (const login of ["ana", "ben"])
    await invite(pool, "Team", account(login));
  await invite(pool, "Eve's", account("eve"));
  const [ana, ben, eve] = [browser(), browser(), browser()];
  await ana.signIn("ana");
  await ben.signIn("ben");
  await eve.signIn("eve");
  const { id } = (await ana.send("GET", "/api/me")).json().workspaces[0];
  const agents = `/api/workspaces/${id}/agents`;
  const models = `/api/workspaces/${id}/models`;
  const settings = {
    ...{ name: "Careful", provider: "anthropic", model: "claude-opus-5-6" },
    ...{ instructions: "Test first.", limit: 1000 },
    ...{ isReadOnly: false, isPaused: false },
  };
  const made = await ana.send("POST", agents, settings);
  assert.equal(made.statusCode, 200);
  const agent = `/api/agents/${made.json().id}`;
  const model = {
    ...{ name: "Mine", url: "https://10.0.0.5/v1", model: "m", host: null },
    ...{ prices: { input: 1, cached: 0, output: 2 }, context: 128_000 },
    key: "secret-key",
  };
  for (const [who, status] of [
    [ben, 403],
    [eve, 404],
    [browser(), 401],
  ] as const)
    for (const [method, path, body] of [
      ["POST", agents, settings],
      ["PUT", agent, settings],
      ["DELETE", agent, undefined],
      ["POST", models, model],
    ] as const)
      assert.equal((await who.send(method, path, body)).statusCode, status);
  assert.equal((await ben.send("GET", agents)).json().length, 3);
  assert.deepEqual((await eve.send("GET", agents)).json(), []);

  for (const wrong of [
    ...[{ name: "Two words" }, { name: "" }, { limit: 999 }, { limit: 1500 }],
    ...[{ instructions: "x".repeat(20_001) }],
  ])
    assert.equal(
      (await ana.send("PUT", agent, { ...settings, ...wrong })).statusCode,
      400,
    );
  const taken = await ana.send("PUT", agent, { ...settings, name: "codex" });
  assert.deepEqual(
    [taken.statusCode, taken.json().error],
    [409, "Another agent is called codex already."],
  );
  const news = { ...settings, limit: null, isPaused: true };
  assert.equal((await ana.send("PUT", agent, news)).statusCode, 204);
  const { id: _, ...saved } = (await ben.send("GET", agents)).json().at(-1);
  assert.deepEqual(saved, news);
  assert.equal((await ana.send("DELETE", agent)).statusCode, 204);
  assert.equal((await ana.send("DELETE", agent)).statusCode, 404);

  // No address in a private network is tried, however it is written.
  for (const [url, problem] of [
    ["https://10.0.0.5/v1", /cannot be used/],
    ["https://2130706433/v1", /cannot be used/],
    ["https://localhost:3100/v1", /cannot be used|own address/],
    ["http://example.com/v1", /cannot be used/],
    ["https://a:b@example.com/v1", /not an address/],
  ] as const) {
    const r = await ana.send("POST", models, { ...model, url });
    assert.equal(r.statusCode, 409);
    assert.match(r.json().error, problem);
  }
  assert.deepEqual((await ana.send("GET", models)).json(), []);
  assert.deepEqual(asked, []);
});

test("a server without a secret says so, and a run without a key does not start", async (t) => {
  const { pool, browser, account, asked } = await setup(t, undefined, {
    vault: null,
  });
  await invite(pool, "Team", account("ana"));
  const ana = browser();
  await ana.signIn("ana");
  const { id } = (await ana.send("GET", "/api/me")).json().workspaces[0];
  const path = `/api/workspaces/${id}`;
  const { canStoreKeys } = (await ana.send("GET", `${path}/spending`)).json();
  assert.equal(canStoreKeys, false);
  const r = await ana.send("PUT", `${path}/keys/anthropic`, { key: GOOD_KEY });
  assert.equal(r.statusCode, 503);
  assert.deepEqual(asked, []);

  await ana.findRepositories("ana");
  const githubId = FAKE_REPOSITORIES[0]!.id;
  await ana.send("POST", `${path}/projects`, { githubId });
  const [project] = (await ana.send("GET", `${path}/projects`)).json();
  const sessionId = randomUUID();
  await ana.send("POST", `${path}/sessions`, {
    sessionId,
    key: "1",
    goal: "Goal",
  });
  const run = { key: "2", projectId: project.id, task: "Do it" };
  const refused = await ana.send(
    "POST",
    `/api/sessions/${sessionId}/runs`,
    run,
  );
  assert.equal(refused.statusCode, 409);
  assert.match(refused.json().error, /needs an Anthropic key/);
});

test("a run's changes can be downloaded, but only inside the workspace", async (t) => {
  const { pool, browser, account } = await setup(t);
  await invite(pool, "Team", account("ana"));
  await invite(pool, "Other", account("ben"));
  const [ana, ben] = [browser(), browser()];
  await ana.signIn("ana");
  await ben.signIn("ben");
  await ana.findRepositories("ana");
  const { workspaces } = (await ana.send("GET", "/api/me")).json();
  const workspace = `/api/workspaces/${workspaces[0].id}`;
  const githubId = FAKE_REPOSITORIES[0]!.id;
  await ana.send("POST", `${workspace}/projects`, { githubId });
  await ana.send("PUT", `${workspace}/keys/anthropic`, { key: GOOD_KEY });
  const [project] = (await ana.send("GET", `${workspace}/projects`)).json();
  const sessionId = randomUUID();
  const created = { sessionId, key: "1", goal: "<b>Goal</b>" };
  await ana.send("POST", `${workspace}/sessions`, created);
  const session = `/api/sessions/${sessionId}`;

  // Only an agent of this workspace can get work, and outsiders cannot see who there is.
  const agents = async (who: typeof ana, id: string) =>
    (await who.send("GET", `/api/workspaces/${id}/agents`)).json();
  const [claude, codex] = await agents(ana, workspaces[0].id);
  assert.deepEqual([claude.name, claude.provider], ["Claude", "anthropic"]);
  assert.deepEqual([codex.name, codex.provider], ["Codex", "openai"]);
  assert.deepEqual(await agents(ben, workspaces[0].id), []);
  const bens = (await ben.send("GET", "/api/me")).json().workspaces[0].id;
  const [other] = await agents(ben, bens);
  const wrong = { key: "x", projectId: project.id, task: "Do it" };
  const refused = await ana.send("POST", `${session}/runs`, {
    ...wrong,
    agentId: other.id,
  });
  assert.equal(refused.statusCode, 404);

  const task = {
    ...{ key: "2", projectId: project.id, task: "Do it" },
    agentId: claude.id,
  };
  const started = await ana.send("POST", `${session}/runs`, task);
  assert.ok(started.statusCode < 300, started.body);
  await pool.query("INSERT INTO runner (id) VALUES ('r1')");
  const job = (await claimRun(pool, "r1"))!;
  const url = `${session}/runs/${job.id}/changes`;
  assert.equal((await ana.send("GET", url)).statusCode, 404); // not finished yet
  const patch = Buffer.from("+<script>alert(1)</script>\n");
  await finishRun(pool, "r1", job, 1, {
    status: "done",
    problem: null,
    cost: 1,
    sandboxSeconds: 1,
    changes: { files: 1, added: 1, removed: 0, patch },
  });

  const mine = await ana.send("GET", url);
  assert.equal(mine.body, String(patch));
  // A browser must never open it as a page, because an agent wrote it.
  assert.match(mine.headers["content-type"] as string, /^text\/plain/);
  assert.match(mine.headers["content-disposition"] as string, /^attachment/);
  const details = (await ana.send("GET", session)).json();
  assert.equal(details.projectId, project.id);
  assert.deepEqual(
    details.agents.map((a: { id: string }) => a.id),
    [claude.id, codex.id],
  );
  assert.deepEqual(Object.values(details.people), ["ana"]);

  // Only someone in the workspace can approve it, and the link in it is this server's own.
  const pullRequest = `${session}/runs/${job.id}/pull-request`;
  const approval = { key: "3", title: " Add <it> " };
  for (const other of [ben, browser()]) {
    const { statusCode } = await other.send("POST", pullRequest, approval);
    assert.ok([401, 404].includes(statusCode));
  }
  for (const title of ["", "  ", "two\nlines", "x".repeat(201)]) {
    const bad = { key: "4", title };
    assert.equal((await ana.send("POST", pullRequest, bad)).statusCode, 400);
  }
  const early = await ana.send("POST", pullRequest, approval);
  assert.equal(early.statusCode, 409); // the run has no starting commit yet
  await pool.query("UPDATE run SET commit_sha = 'abc'");
  const step = `${session}/runs/${job.id}/approve`;
  for (const other of [ben, browser()]) {
    const { statusCode } = await other.send("POST", step, { key: "6" });
    assert.ok([401, 404].includes(statusCode));
  }
  assert.equal((await ana.send("POST", step, { key: "6" })).statusCode, 200);
  const merge = (await claimMerge(pool, "r1"))!;
  await finishMerge(pool, "r1", merge, {
    ...{ result: "joined", checked: true, commit: "abc" },
    changes: { files: 1, added: 1, removed: 0, patch },
  });
  const code = `${session}/code/${job.id}`;
  assert.equal((await ana.send("GET", code)).body, String(patch));
  const approved = await ana.send("POST", pullRequest, approval);
  assert.equal(approved.statusCode, 200, approved.body);
  const repeated = await ana.send("POST", pullRequest, approval);
  assert.equal(repeated.statusCode, 200);
  const second = { key: "5", title: "Again" };
  const busy = await ana.send("POST", pullRequest, second);
  assert.equal(busy.statusCode, 409);
  assert.match(busy.json().error, /already being prepared/);
  const publication = (await claimPublication(pool, "r1"))!;
  assert.equal(publication.title, "Add <it>");
  assert.equal(
    publication.sessionUrl,
    `http://localhost:5173/sessions/${sessionId}`,
  );
  assert.deepEqual(publication.participants, ["ana"]);
  assert.equal(await claimPublication(pool, "r1"), null);

  for (const path of [url, session, code])
    for (const other of [ben, browser()]) {
      const { statusCode, body } = await other.send("GET", path);
      assert.ok([401, 404].includes(statusCode), `${path}: ${statusCode}`);
      assert.ok(!body.includes("Goal") && !body.includes("alert"));
    }
});

test("an invited person signs in to the session they were sent", async (t) => {
  const { pool, browser, account } = await setup(t);
  await invite(pool, "Team", account("ana"));
  const [ana, ben, eve] = [browser(), browser(), browser()];
  await ana.signIn("ana");
  const workspaceId = (await ana.send("GET", "/api/me")).json().workspaces[0]
    .id;
  const people = `/api/workspaces/${workspaceId}/people`;
  const sessionId = randomUUID();
  await ana.send("POST", `/api/workspaces/${workspaceId}/sessions`, {
    sessionId,
    key: "create",
    goal: "Goal",
  });
  const visit = async (who: typeof ben, login: string, session: string) =>
    (
      await who.send(
        "GET",
        await who.visitGitHub(login, `/auth/github?session=${session}`),
      )
    ).headers.location;
  assert.equal(await visit(ben, "ben", sessionId), "/?signin=not-invited");

  const invited = await ana.send("POST", people, {
    login: "ben",
    role: "editor",
  });
  assert.equal(invited.statusCode, 204);
  const nobody = await ana.send("POST", people, {
    login: "nobody",
    role: "editor",
  });
  assert.equal(nobody.statusCode, 422);
  assert.match(nobody.json().error, /no account called "nobody"/);
  assert.equal(await visit(ben, "ben", sessionId), `/sessions/${sessionId}`);
  // Only a session's id is taken, so a link cannot send people to another site.
  assert.equal(await visit(ben, "ben", "//evil.example"), "/");
  const session = await ben.send("GET", `/api/sessions/${sessionId}`);
  assert.equal(session.statusCode, 200);

  // An editor sees who is there, and cannot change it. Outsiders see nothing.
  const list = (await ben.send("GET", people)).json();
  assert.deepEqual(
    list.map((p: any) => [p.login, p.role, p.hasJoined]),
    [
      ["ana", "admin", true],
      ["ben", "editor", true],
    ],
  );
  const { ana: anaId, ben: benId } = FAKE_ACCOUNTS;
  for (const r of [
    await ben.send("POST", people, { login: "eve", role: "admin" }),
    await ben.send("PUT", `${people}/${benId}`, { role: "admin" }),
    await ben.send("DELETE", `${people}/${anaId}`),
  ])
    assert.equal(r.statusCode, 403);
  await invite(pool, "Other", account("eve"));
  await eve.signIn("eve");
  assert.deepEqual((await eve.send("GET", people)).json(), []);

  // Eve is signed in already, so she gets in at once.
  await ana.send("POST", people, { login: "eve", role: "viewer" });
  assert.equal(
    (await eve.send("GET", `/api/sessions/${sessionId}`)).statusCode,
    200,
  );
  await ana.send("DELETE", `${people}/${benId}`);
  // One admin always stays.
  for (const r of [
    await ana.send("DELETE", `${people}/${anaId}`),
    await ana.send("PUT", `${people}/${anaId}`, { role: "editor" }),
  ])
    assert.match(`${r.statusCode} ${r.json().error}`, /^409 ana is the only/);
  assert.equal(
    (await ben.send("GET", `/api/sessions/${sessionId}`)).statusCode,
    404,
  );
  const left = (await ana.send("GET", people)).json();
  assert.deepEqual(
    left.map((p: any) => p.login),
    ["ana", "eve"],
  );
});

test("only people in the workspace can send a run messages", async (t) => {
  const { pool, browser, account } = await setup(t);
  await invite(pool, "Team", account("ana"));
  await invite(pool, "Other", account("eve"));
  const [ana, eve] = [browser(), browser()];
  await Promise.all([ana.signIn("ana"), eve.signIn("eve")]);
  const me = (await ana.send("GET", "/api/me")).json();
  const workspaceId = me.workspaces[0].id;
  const projectId = await addProject(pool, me.id, workspaceId);
  const sessionId = randomUUID();
  const create = { sessionId, key: "create", goal: "Goal" };
  await ana.send("POST", `/api/workspaces/${workspaceId}/sessions`, create);
  const runs = `/api/sessions/${sessionId}/runs`;
  const task = { key: "run", projectId, task: "Do it" };
  const { runId } = (await ana.send("POST", runs, task)).json();
  const path = `${runs}/${runId}/messages`;
  const message = { key: "m", text: "Hi", urgent: false };
  assert.equal((await ana.send("POST", path, message)).statusCode, 200);
  assert.equal((await eve.send("POST", path, message)).statusCode, 404);
  assert.equal((await browser().send("POST", path, message)).statusCode, 401);
  await ana.send("POST", `${runs}/${runId}/stop`, { key: "stop" });
  const late = await ana.send("POST", path, { ...message, key: "late" });
  assert.equal(late.statusCode, 409);
  assert.match(late.json().error, /did not get your message/);
});

test("two people plan together, and neither overwrites the other", async (t) => {
  const { pool, browser, account } = await setup(t);
  for (const login of ["ana", "ben"])
    await invite(pool, "Team", account(login));
  await invite(pool, "Other", account("eve"));
  const [ana, ben, eve] = [browser(), browser(), browser()];
  await Promise.all([ana.signIn("ana"), ben.signIn("ben"), eve.signIn("eve")]);
  const me = (await ana.send("GET", "/api/me")).json();
  const workspaceId = me.workspaces[0].id;
  const projectId = await addProject(pool, me.id, workspaceId);
  const sessionId = randomUUID();
  const create = { sessionId, key: "create", goal: "Goal" };
  await ana.send("POST", `/api/workspaces/${workspaceId}/sessions`, create);
  const tasks = `/api/sessions/${sessionId}/tasks`;
  const agents = `/api/workspaces/${workspaceId}/agents`;
  const [claude] = (await ana.send("GET", agents)).json();
  const fields = {
    ...{ title: "First", description: "", checks: ["Works"], files: [] },
    ...{ responsible: null, agentId: null, waitsFor: [] },
  };
  const add = async (key: string, more: object) => {
    const r = await ana.send("POST", tasks, { key, ...fields, ...more });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().taskId as string;
  };
  const first = await add("a", { agentId: claude.id });
  const second = await add("b", { title: "Second", waitsFor: [first] });
  assert.equal(await add("a", { agentId: claude.id }), first); // a repeat

  // Both saw version 1. Ben saves first.
  const save = { version: 1, ...fields, agentId: claude.id };
  const bens = { key: "c", ...save, responsible: me.id };
  const saved = await ben.send("PUT", `${tasks}/${first}`, bens);
  assert.deepEqual(saved.json(), { version: 2 });
  const late = await ana.send("PUT", `${tasks}/${first}`, {
    ...{ key: "d", ...save, title: "Mine" },
  });
  assert.equal(late.statusCode, 409);
  assert.match(late.json().error, /^ben changed this task in the meantime/);
  const circle = { key: "e", ...save, version: 2, waitsFor: [second] };
  const refused = await ana.send("PUT", `${tasks}/${first}`, circle);
  assert.equal(refused.statusCode, 409);
  assert.match(refused.json().error, /“First” → “Second” → “First”/);

  const move = { key: "f", before: first, next: null };
  const moved = await ben.send("POST", `${tasks}/${second}/move`, move);
  assert.equal(moved.statusCode, 200);
  const approve = `/api/sessions/${sessionId}/plan/approve`;
  const seen = (version: number) => ({
    key: `approve ${version}`,
    tasks: [
      { taskId: first, version },
      { taskId: second, version: 1 },
    ],
  });
  assert.equal((await ana.send("POST", approve, seen(1))).statusCode, 409);
  assert.equal((await ana.send("POST", approve, seen(2))).statusCode, 200);
  const start = { key: "g", version: 2, projectId };
  const started = await ana.send("POST", `${tasks}/${first}/start`, start);
  assert.ok(started.json().runId, started.body);
  const remove = { key: "h", version: 1 };
  const removed = await ben.send("POST", `${tasks}/${second}/remove`, remove);
  assert.equal(removed.statusCode, 200);

  const events = await ana.send("GET", `/api/sessions/${sessionId}/events`);
  assert.deepEqual(
    events.json().map((e: { type: string }) => e.type),
    [
      ...["session.created", "task.created", "task.created", "task.changed"],
      ...["task.moved", "plan.approved", "run.requested", "task.removed"],
    ],
  );
  for (const [method, path, body] of [
    ["POST", tasks, { key: "x", ...fields }],
    ["PUT", `${tasks}/${first}`, { key: "x", ...save }],
    ["POST", `${tasks}/${first}/move`, { ...move, before: null }],
    ["POST", `${tasks}/${first}/remove`, remove],
    ["POST", `${tasks}/${first}/start`, start],
    ["POST", approve, seen(2)],
    [
      "POST",
      `/api/sessions/${sessionId}/plan`,
      { key: "x", projectId, agentId: claude.id, text: "" },
    ],
  ] as const) {
    assert.equal((await eve.send(method, path, body)).statusCode, 404);
    assert.equal((await browser().send(method, path, body)).statusCode, 401);
  }
  const empty = { key: "y", ...fields, title: " " };
  assert.equal((await ana.send("POST", tasks, empty)).statusCode, 400);
});
