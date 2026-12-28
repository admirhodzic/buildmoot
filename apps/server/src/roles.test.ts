import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import * as db from "@buildmoot/db";
import {
  addMember,
  addProject,
  createTestDatabase,
  testVault,
} from "@buildmoot/db/testing";
import { hasRole, ROLES, TESTED_MODELS, type Role } from "@buildmoot/shared";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";

/** Answers for GitHub and for every provider, so that nothing leaves this computer. */
async function createFake(t: TestContext): Promise<string> {
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ id: 77, login: "someone", type: "User" }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

type Method = "GET" | "POST" | "PUT" | "DELETE";
/** The lowest role for it, and what to send. Text is the content of a file. */
type Route = [Method, string, Role, (object | string | (() => object))?];

test("every action is for its role and the ones above, and for nobody else", async (t) => {
  const { pool, drop } = await createTestDatabase();
  const url = await createFake(t);
  const config = loadConfig({});
  const app = createApp(
    pool,
    {
      ...{ ...config, vault: testVault, urlOf: () => url },
      github: { ...config.github, url, apiUrl: url },
    },
    () => {},
  );
  t.after(async () => {
    await app.close();
    await drop();
  });
  const found: string[] = [];
  app.addHook("onRoute", ({ method, url, websocket }) => {
    for (const m of [method].flat())
      if (url.startsWith("/api/") && m !== "HEAD" && m !== "OPTIONS")
        found.push(`${websocket ? "LIVE" : m} ${url}`);
  });
  await db.migrate(pool);

  const admin = await addMember(pool, "Team", 1);
  const { workspaceId } = admin;
  const adminId = admin.actor.id!;
  const people = {} as Record<Role, typeof admin>;
  for (const [i, role] of ROLES.entries()) {
    people[role] = await addMember(pool, "Team", 10 + i);
    await db.changeRole(pool, adminId, workspaceId, 10 + i, role);
  }
  const eve = await addMember(pool, "Other", 5);
  await addMember(pool, "Team", 6); // whose role is changed, and who is removed
  const projectId = await addProject(pool, adminId, workspaceId);
  const [agent] = await db.listAgents(pool, adminId, workspaceId);
  const model = TESTED_MODELS[0]!;
  const modelId = await db.createModel(
    ...([pool, testVault, adminId, workspaceId, model, "some-key"] as const),
  );
  const sessionId = randomUUID();
  const by = () => ({ sessionId, key: randomUUID(), actor: admin.actor });
  await db.createSession(pool, by(), workspaceId, "Goal");
  const { fileId } = await db.addFile(pool, by(), "a.md", Buffer.from("Hi"));
  const { runId } = await db.startRun(pool, by(), projectId, "Do it");

  // Things that do not exist are enough for the rest: whoever may not do it must not hear that either.
  const id = randomUUID();
  const key = () => ({ key: randomUUID() });
  const settings = {
    ...{ name: "Careful", provider: "anthropic", model: null },
    ...{ instructions: "", limit: null, isReadOnly: false, isPaused: false },
  };
  const task = {
    ...{ title: "T", description: "", checks: [], files: [], waitsFor: [] },
    ...{ responsible: null, agentId: null },
  };
  const seen = [{ taskId: id, version: 1 }];
  const project = {
    ...{ setupCommand: "", checkCommand: "", autoReview: false },
    instructions: "",
  };
  const hidden = { ...model, url: "https://10.0.0.5/v1" }; // is refused before anything is sent
  const w = "/api/workspaces/:workspace";
  const s = "/api/sessions/:session";
  const routes: Route[] = [
    ["GET", "/api/me", "viewer"],
    ["GET", "/api/repositories", "viewer"],
    ["GET", `${w}/sessions`, "viewer"],
    ["GET", `${w}/people`, "viewer"],
    ["GET", `${w}/projects`, "viewer"],
    ["GET", `${w}/agents`, "viewer"],
    ["GET", `${w}/models`, "viewer"],
    ["GET", `${w}/spending`, "viewer"],
    ["GET", s, "viewer"],
    ["GET", `${s}/events`, "viewer"],
    ["GET", `${s}/runs/:run/changes`, "viewer"],
    ["GET", `${s}/code/:run`, "viewer"],
    ["GET", `${s}/files/:file/content`, "viewer"],
    ["POST", `${s}/messages`, "viewer", { text: "Hello" }],
    [
      ...(["POST", `${s}/files/:file/comments`, "viewer"] as const),
      { version: 1, quote: "Hi", text: "Why?" },
    ],

    [
      ...(["POST", `${w}/sessions`, "editor"] as const),
      () => ({ sessionId: randomUUID(), goal: "Another" }),
    ],
    ["PUT", `${s}/name`, "editor", { name: "New name" }],
    [
      ...(["POST", `${s}/runs`, "editor"] as const),
      { projectId, task: "Do it" },
    ],
    [
      ...(["POST", `${s}/runs/:run/messages`, "editor"] as const),
      { text: "Hi", urgent: false },
    ],
    ["POST", `${s}/runs/:run/stop`, "editor", {}],
    ["POST", `${s}/runs/:run/lock`, "editor", {}],
    ["POST", `${s}/runs/:run/unlock`, "editor", {}],
    ["POST", `${s}/runs/:run/hand-over`, "editor", { to: id }],
    ["POST", `${s}/runs/:run/retry`, "editor", {}],
    ["POST", `${s}/runs/:run/approve`, "editor", {}],
    ["POST", `${s}/runs/:run/withdraw`, "editor", {}],
    ["POST", `${s}/runs/:run/review`, "editor", {}],
    [
      ...(["POST", `${s}/runs/:run/revise`, "editor"] as const),
      { text: "Again", findings: [] },
    ],
    ["POST", `${s}/runs/:run/pull-request`, "editor", { title: "Title" }],
    ["POST", `${s}/findings/:none/dismiss`, "editor", {}],
    ["POST", `${s}/stop`, "editor", {}],
    [
      ...(["POST", `${s}/plan`, "editor"] as const),
      { projectId, agentId: agent!.id, text: "" },
    ],
    ["POST", `${s}/plan/approve`, "editor", { tasks: seen }],
    ["POST", `${s}/plan/start`, "editor", { tasks: seen, projectId }],
    ["POST", `${s}/tasks`, "editor", task],
    ["PUT", `${s}/tasks/:none`, "editor", { version: 1, ...task }],
    [
      ...(["POST", `${s}/tasks/:none/move`, "editor"] as const),
      { before: null, next: null },
    ],
    ["POST", `${s}/tasks/:none/remove`, "editor", { version: 1 }],
    ["POST", `${s}/tasks/:none/start`, "editor", { version: 1, projectId }],
    ["POST", `${s}/tasks/:none/cancel-start`, "editor", {}],
    ["POST", `${s}/files?name=b.md`, "editor", "text"],
    ["POST", `${s}/files/:file/versions`, "editor", "text"],
    ["POST", `${s}/files/:file/updates`, "editor", "text"],
    ["POST", `${s}/files/:file/keep`, "editor", {}],
    ["POST", `${s}/files/:file/restore`, "editor", { version: 1 }],
    ["POST", `${s}/files/:file/remove`, "editor", {}],
    ["POST", `${s}/file-comments/:none/resolve`, "editor", {}],
    ["POST", "/api/projects/:project/checkouts", "editor"],

    ["PUT", "/api/projects/:project", "maintainer", project],

    ["POST", `${w}/people`, "admin", { login: "someone", role: "viewer" }],
    ["PUT", `${w}/people/6`, "admin", { role: "maintainer" }],
    ["DELETE", `${w}/people/6`, "admin"],
    ["POST", `${w}/projects`, "admin", { githubId: 100 }],
    ["POST", `${w}/agents`, "admin", settings],
    ["PUT", "/api/agents/:agent", "admin", { ...settings, name: "Other" }],
    ["DELETE", "/api/agents/:agent", "admin"],
    ["POST", `${w}/models`, "admin", { ...hidden, key: "some-key" }],
    ["PUT", "/api/models/:model", "admin", { ...hidden, key: null }],
    ["DELETE", "/api/models/:model", "admin"],
    ["PUT", `${w}/run-limit`, "admin", { limit: 1_000_000 }],
    ["PUT", `${w}/keys/openai`, "admin", { key: "k".repeat(30) }],
    ["DELETE", `${w}/keys/openai`, "admin"],
    ["DELETE", "/api/projects/:project", "admin"],
    ["DELETE", s, "admin"], // someone else's
  ];

  const ids: Record<string, string> = {
    ...{ workspace: workspaceId, session: sessionId, project: projectId },
    ...{ run: runId, file: fileId, agent: agent!.id, model: modelId, none: id },
  };
  const attempt = async (
    token: string | null,
    [method, path, , given]: Route,
  ) => {
    let url = path.replace(/:(\w+)/g, (_, name) => ids[name]!);
    const isFile = typeof given === "string";
    if (isFile) url += `${url.includes("?") ? "&" : "?"}key=${randomUUID()}`;
    const fields = typeof given === "function" ? given() : given;
    const needsKey = path.startsWith(s) || path === `${w}/sessions`;
    const body =
      isFile || !fields || !needsKey ? fields : { ...key(), ...(fields as {}) };
    const r = await app.inject({
      ...{ method, url },
      ...(body !== undefined && { payload: body as object | string }),
      headers: isFile ? { "content-type": "application/octet-stream" } : {},
      cookies: token ? { buildmoot: token } : {},
    });
    return r;
  };

  for (const route of routes) {
    const [method, path, needed] = route;
    const name = `${method} ${path}`;
    assert.equal((await attempt(null, route)).statusCode, 401, name);
    if (method !== "GET")
      assert.equal((await attempt(eve.token, route)).statusCode, 404, name);
    for (const role of ROLES) {
      const { statusCode, body } = await attempt(people[role].token, route);
      const about = `${name} as ${role}: ${statusCode} ${body}`;
      if (!hasRole(role, needed)) {
        assert.equal(statusCode, 403, about);
        assert.match(
          JSON.parse(body).error,
          /^Only .*admins can (do this|delete it)\.$/,
        );
      } else {
        // It may still be impossible, such as for something that does not exist.
        assert.ok(![400, 401, 403, 415].includes(statusCode), about);
        assert.ok(statusCode < 500, about);
      }
    }
  }

  // Whoever adds a route for people who are signed in has to say here who it is for.
  const shape = (route: string) =>
    route
      .replace(/\?.*/, "")
      .replace(/:\w+/g, ":x")
      .replace(/people\/6/, "people/:x")
      .replace(/keys\/openai/, "keys/:x");
  const tried = new Set(
    routes.map(([method, path]) => shape(`${method} ${path}`)),
  );
  const others = new Set(found.map(shape).filter((r) => !tried.has(r)));
  assert.ok(found.length > 60, "the routes are not found");
  assert.deepEqual([...others].sort(), [
    "LIVE /api/sessions/:x/files/:x/live", // for reading, see live.test.ts and files.test.ts
    "LIVE /api/sessions/:x/live",
  ]);
});

test("whoever started a session can delete it, unless they may only read now", async (t) => {
  const { pool, drop } = await createTestDatabase();
  t.after(drop);
  await db.migrate(pool);
  const ana = await addMember(pool, "Team", 1);
  const { actor: ben, workspaceId } = await addMember(pool, "Team", 2);
  const start = async () => {
    const sessionId = randomUUID();
    const request = { sessionId, key: "create", actor: ben };
    await db.createSession(pool, request, workspaceId, "Goal");
    return sessionId;
  };
  await db.deleteSession(pool, ben.id!, await start());
  const second = await start();
  await db.changeRole(pool, ana.actor.id!, workspaceId, 2, "viewer");
  await assert.rejects(db.deleteSession(pool, ben.id!, second), db.NotAllowed);
  await db.deleteSession(pool, ana.actor.id!, second);
});
