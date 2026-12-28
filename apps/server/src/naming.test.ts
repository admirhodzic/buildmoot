import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import * as db from "@buildmoot/db";
import {
  addMember,
  createTestDatabase,
  testVault,
} from "@buildmoot/db/testing";
import { shortName } from "@buildmoot/shared";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";

async function setup(t: TestContext) {
  const { pool, connect, drop } = await createTestDatabase();
  await db.migrate(pool);
  /** What the models were asked, and what they answer next. */
  const asked: { path: string; key: unknown; body: any }[] = [];
  const answers: (string | null)[] = [];
  const provider = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { headers, url } = request;
    const key = headers["x-api-key"] ?? headers.authorization;
    asked.push({ path: url!, key, body: JSON.parse(body) });
    const text = answers.shift();
    if (typeof text !== "string") return response.writeHead(400).end("{}");
    response.end(
      JSON.stringify(
        url === "/v1/messages"
          ? { stop_reason: "end_turn", content: [{ type: "text", text }] }
          : {
              status: "completed",
              output: [
                { type: "reasoning" },
                { type: "message", content: [{ type: "output_text", text }] },
              ],
            },
      ),
    );
  }).listen(0, "127.0.0.1");
  await once(provider, "listening");
  const url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  const reports: unknown[][] = [];
  const config = { ...loadConfig({}), vault: testVault, urlOf: () => url };
  const app = createApp(connect(), config, (...a) => void reports.push(a));
  await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(async () => {
    await app.close();
    provider.close();
    await drop();
  });
  const ana = await addMember(pool, "Team", 1);
  const ben = await addMember(pool, "Team", 2);
  const { workspaceId } = ana;
  const saveKey = (name: string) =>
    db.saveKey(pool, testVault, ana.actor.id, workspaceId, name, `${name}-key`);
  const send = (
    who: typeof ana,
    method: "POST" | "PUT" | "DELETE",
    path: string,
    payload?: object,
  ) =>
    app.inject({
      ...{ method, url: `/api/${path}`, payload },
      cookies: { buildmoot: who.token },
    });
  const create = async (goal = "") => {
    const sessionId = randomUUID();
    const path = `workspaces/${workspaceId}/sessions`;
    const body = { sessionId, key: "1", goal };
    assert.equal((await send(ben, "POST", path, body)).statusCode, 200);
    return sessionId;
  };
  const say = (sessionId: string, text: string) =>
    send(ben, "POST", `sessions/${sessionId}/messages`, {
      ...{ key: randomUUID(), text },
    });
  const nameOf = async (sessionId: string) =>
    (await db.listSessions(pool, ana.actor.id, workspaceId)).find(
      (s) => s.id === sessionId,
    )?.name;
  const until = async (check: () => Promise<boolean> | boolean) => {
    for (let i = 0; !(await check()); i++) {
      assert.ok(i < 100, "nothing happened");
      await sleep(50);
    }
  };
  const { port } = app.server.address() as AddressInfo;
  return {
    ...{ pool, ana, ben, asked, answers, reports, port },
    ...{ saveKey, send, create, say, nameOf, until },
  };
}

test("a session gets a short name from its first messages", async (t) => {
  const s = await setup(t);
  const { asked, answers, create, say, nameOf, until } = s;
  const long =
    "Please look at the invoices from last year, and find the unpaid.";

  // Without a key, only the text itself can be the name.
  const plain = await create(long);
  assert.equal(await nameOf(plain), shortName(long));
  await sleep(100);
  assert.equal(asked.length, 0);

  await s.saveKey("anthropic");
  const chat = await create();
  await sleep(100);
  assert.equal(asked.length, 0); // nobody has said anything yet
  answers.push("-", "“Unpaid invoices from last year.”\n");
  await say(chat, "Hi!");
  await until(() => asked.length === 1);
  await sleep(100);
  assert.equal(await nameOf(chat), "Hi!");
  await say(chat, long);
  await until(async () => (await nameOf(chat)) !== "Hi!");
  assert.equal(await nameOf(chat), "Unpaid invoices from last year");
  assert.deepEqual(
    [asked[1]!.path, asked[1]!.key],
    ["/v1/messages", "anthropic-key"],
  );
  assert.match(asked[1]!.body.messages[0].content, /Hi!\n\nPlease look/);
  const events = await db.readEvents(s.pool, s.ana.actor.id, chat);
  assert.deepEqual(events.at(-1)!.payload, {
    name: "Unpaid invoices from last year",
  });

  // It keeps this name.
  await say(chat, "Now something else.");
  await sleep(100);
  assert.equal(asked.length, 2);

  // If one provider refuses, for example without credit, the other is asked.
  await s.saveKey("openai");
  answers.push(null, "Garden party");
  const party = await create("Plan the party in the garden");
  await until(async () => (await nameOf(party)) === "Garden party");
  assert.deepEqual(
    [asked[3]!.path, asked[3]!.key],
    ["/v1/responses", "Bearer openai-key"],
  );
  assert.equal(asked[3]!.body.store, false);
  assert.deepEqual(s.reports, []);
});

test("people can rename a session, and then nothing else does", async (t) => {
  const s = await setup(t);
  const { ana, ben, asked, answers, send, say, nameOf, until } = s;
  const sessionId = await s.create();
  const path = `sessions/${sessionId}/name`;
  const rename = async (who: typeof ana, name: string) =>
    (await send(who, "PUT", path, { key: randomUUID(), name })).statusCode;

  // Someone renames it while a model still looks for a name.
  await s.saveKey("anthropic");
  answers.push("Too late");
  await say(sessionId, "Look at the invoices.");
  await until(() => asked.length === 1);
  // Not shortened, and ben is neither an admin nor needs to be one.
  const long = `# 2. Invoices. ${"And more ".repeat(8)}`.trim();
  assert.equal(await rename(ben, ` ${long} `), 200);
  const chosen = await nameOf(sessionId);
  assert.equal(chosen, long);
  await say(sessionId, "Now something else.");
  await sleep(200);
  assert.equal(await nameOf(sessionId), long);
  assert.equal(asked.length, 1);

  assert.equal(await rename(ana, "Invoices"), 200);
  assert.equal(await rename(ana, "Invoices"), 200); // nothing new
  assert.equal(await nameOf(sessionId), "Invoices");
  const named = (await db.readEvents(s.pool, ana.actor.id, sessionId))
    .filter((e) => e.type === "session.named" && e.actor.type === "person")
    .map((e) => e.actor.id);
  assert.deepEqual(named, [ben.actor.id, ana.actor.id]);

  // A model's name that comes after a person's changes nothing.
  const other = await s.create();
  const body = { key: "2", name: "Chosen" };
  const r = await send(ben, "PUT", `sessions/${other}/name`, body);
  assert.equal(r.statusCode, 200);
  await db.nameSession(s.pool, other, "Too late");
  assert.equal(await nameOf(other), "Chosen");

  for (const name of ["", "  ", "two\nlines", "x".repeat(101)])
    assert.equal(await rename(ana, name), 400);
  const eve = await addMember(s.pool, "Other team", 3);
  assert.equal(await rename(eve, "Mine"), 404);
  assert.deepEqual(s.reports, []);
});

test("a deleted session is gone at once for everyone who has it open", async (t) => {
  const { ana, create, send, port, nameOf, until, reports } = await setup(t);
  const sessionId = await create("Goal");
  const socket = new WebSocket(
    `ws://127.0.0.1:${port}/api/sessions/${sessionId}/live?after=0`,
    {
      headers: {
        ...{
          cookie: `buildmoot=${ana.token}`,
          origin: "http://localhost:5173",
        },
      },
    } as never,
  );
  let closed = 0;
  socket.onclose = ({ code }) => void (closed = code);
  await once(socket, "message");
  const path = `sessions/${sessionId}`;
  assert.equal((await send(ana, "DELETE", path)).statusCode, 204); // an admin
  await until(() => closed > 0);
  assert.equal(closed, 4404);
  assert.equal(await nameOf(sessionId), undefined);
  assert.equal((await send(ana, "DELETE", path)).statusCode, 404);
  assert.deepEqual(reports, []);
});

test("only whoever started a session and the admins can delete it", async (t) => {
  const { pool, ana, ben, send } = await setup(t);
  const sessionId = randomUUID();
  const { workspaceId, actor } = ana;
  await db.createSession(pool, { sessionId, key: "1", actor }, workspaceId, "");
  const r = await send(ben, "DELETE", `sessions/${sessionId}`);
  assert.equal(r.statusCode, 403);
  assert.match(r.json().error, /Only the person who started/);
});
