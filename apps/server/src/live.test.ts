import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { connect, type AddressInfo, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import * as db from "@buildmoot/db";
import {
  addMember,
  addProject,
  createTestDatabase,
} from "@buildmoot/db/testing";
import type { Actor, Role } from "@buildmoot/shared";
import { followSession, type LiveState } from "../../web/src/live.ts";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";

const ORIGIN = "http://localhost:5173";

async function setup(t: TestContext, liveEveryMs = 60_000) {
  const { pool, connect, drop } = await createTestDatabase();
  const ends: (() => unknown)[] = [];
  t.after(async () => {
    for (const end of ends.reverse()) await end();
    await drop();
  });
  await db.migrate(pool);
  const reports: unknown[][] = [];
  const startBackend = async () => {
    const own = connect();
    const app = createApp(
      own,
      { ...loadConfig({}), liveEveryMs },
      (...args) => void reports.push(args),
    );
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    ends.push(() => app.close());
    return { app, url: `ws://127.0.0.1:${port}` };
  };
  const { app, url } = await startBackend();
  const ana = await addMember(pool, "Team", 1);
  const ben = await addMember(pool, "Team", 2);
  const eve = await addMember(pool, "Other", 3);
  const sessionId = randomUUID();
  const as = (actor: Actor) => ({ sessionId, key: randomUUID(), actor });
  await db.createSession(pool, as(ana.actor), ana.workspaceId, "Goal");
  const post = (text: string, actor = ana.actor) =>
    db.postMessage(pool, as(actor), text);

  const open = (token: string, base = url, after = 0, origin = ORIGIN) =>
    // Browsers add these headers by themselves.
    new WebSocket(`${base}/api/sessions/${sessionId}/live?after=${after}`, {
      headers: { cookie: `buildmoot=${token}`, origin },
    } as never);
  /** Follows the session with the same code as the page. */
  const follow = (token: string, base = url) => {
    let state: LiveState = {
      events: [],
      present: [],
      role: null,
      isLoaded: false,
      isConnected: false,
    };
    const session = followSession({
      connect: (after) => open(token, base, after),
      onChange: (s) => (state = s),
      mayRetry: async () => true,
      retryMs: 200,
    });
    ends.push(session.stop);
    return {
      ...session,
      state: () => state,
      names: () => state.present.map((p) => p.login).join(),
    };
  };
  const until = async (what: () => unknown, message: string) => {
    for (let i = 0; !what(); i++) {
      assert.ok(i < 200, message);
      await sleep(25);
    }
  };
  /** What a connection receives before it is closed or refused. */
  const listen = async (socket: WebSocket) => {
    let received = "";
    socket.onmessage = ({ data }) => void (received += data);
    const code = await new Promise<number>((resolve) => {
      socket.onclose = (e) => resolve(e.code);
      socket.onerror = () => resolve(1006); // refused
      setTimeout(resolve, 4000, 0).unref();
    });
    return { received, code };
  };
  return {
    ...{ pool, app, url, startBackend, reports },
    ...{ ana, ben, eve, sessionId, as, post, open, follow, until, listen },
  };
}

test("two people see the same history after one was offline during a run", async (t) => {
  const { pool, ana, ben, as, post, follow, until, sessionId } = await setup(t);
  const [anas, bens] = [follow(ana.token), follow(ben.token)];
  await until(() => anas.names() === "user1,user2", "not both present");
  await until(() => bens.names() === "user1,user2", "Ben sees too few");

  await pool.query("INSERT INTO runner (id) VALUES ('r1')");
  const projectId = await addProject(pool, ana.actor.id, ana.workspaceId);
  await db.startRun(pool, as(ana.actor), projectId, "Do it");
  const job = (await db.claimRun(pool, "r1"))!;
  let step = 0;
  const say = (text: string) =>
    db.recordProgress(pool, "r1", job, ++step, {
      type: "run.text",
      payload: { text },
    });
  await say("Starting");
  await until(() => bens.state().events.length === 3, "Ben missed the start");

  bens.disconnect(); // and it tries again by itself while the run goes on
  await until(() => anas.names() === "user1", "Ben still counts as present");
  assert.equal(bens.state().isConnected, false);
  for (let i = 0; i < 60; i++)
    await Promise.all([say(`${i} `), post(`note ${i}`)]);
  await db.finishRun(pool, "r1", job, ++step, {
    status: "done",
    problem: null,
    cost: 5,
    sandboxSeconds: 1,
    changes: null,
  });

  const last = (await pool.query("SELECT max(seq) FROM event")).rows[0].max;
  for (const one of [anas, bens])
    await until(() => one.state().events.at(-1)?.seq === last, "not complete");
  assert.deepEqual(bens.state().events, anas.state().events);
  const saved = await db.readEvents(pool, ana.actor.id, sessionId);
  assert.deepEqual(anas.state().events, saved);
  assert.equal(saved.length, last);
});

test("a long history arrives in parts, and new events right after they are saved", async (t) => {
  const { pool, ana, post, follow, until, sessionId } = await setup(t);
  await pool.query(
    `INSERT INTO event (session_id, seq, actor_type, actor_id, type, payload)
     SELECT $1, n, 'person', $2, 'message.posted', '{"text":"x"}' FROM generate_series(2, 1200) n`,
    [sessionId, ana.actor.id],
  );
  await pool.query("UPDATE session SET last_seq = 1200");
  const anas = follow(ana.token);
  await until(() => anas.state().isLoaded, "not loaded");
  assert.equal(anas.state().events.length, 1200);
  await sleep(300); // the backend listens by now
  const started = performance.now();
  await post("new");
  await until(() => anas.state().events.length === 1201, "no news");
  assert.ok(performance.now() - started < 1000);
});

test("people on different backends see each other, and a crash does not leave anyone behind", async (t) => {
  const { pool, ana, ben, post, follow, until, startBackend } = await setup(
    t,
    200,
  );
  const second = await startBackend();
  const anas = follow(ana.token);
  const bens = follow(ben.token, second.url);
  const again = follow(ben.token, second.url); // a second tab
  await until(() => anas.names() === "user1,user2", "Ben is not seen");
  await post("hello");
  await until(() => bens.state().events.length === 2, "no message");
  bens.stop();
  await sleep(500);
  assert.equal(anas.names(), "user1,user2"); // the other tab is open
  again.stop();
  await until(() => anas.names() === "user1", "Ben has left");

  // A backend that crashed never says that its people are gone.
  await pool.query(
    `INSERT INTO presence SELECT gen_random_uuid(), s.id, $1, now() - interval '46 seconds' FROM session s`,
    [ben.actor.id],
  );
  await sleep(500);
  assert.equal(anas.names(), "user1");
  assert.equal((await pool.query("SELECT FROM presence")).rowCount, 1);

  // One that stops in an orderly way takes everyone off at once.
  const more = follow(ben.token, second.url);
  await until(() => anas.names() === "user1,user2", "Ben is not back");
  await second.app.close();
  await until(() => anas.names() === "user1", "Ben is still there");
  assert.equal(more.state().isConnected, false);
});

test("a backend can stop while a browser is connecting", async (t) => {
  const { pool, ana, sessionId, follow, until, startBackend } = await setup(t);
  const { app, url } = await startBackend();
  const sockets: Socket[] = [];
  app.server.on("connection", (socket) => sockets.push(socket));
  const anas = follow(ana.token, url);
  await until(() => anas.names() === "user1", "not present");
  // Stopping takes Ana off, so it waits for as long as this keeps the table.
  const client = await pool.connect();
  await client.query("BEGIN; LOCK TABLE presence");
  let isStopped = false;
  const stopping = app.close().then(() => (isStopped = true));
  await until(() => !anas.state().isConnected, "still connected");
  // Unlike a browser, this never closes the connection by itself.
  const late = connect({ port: Number(new URL(url).port), host: "127.0.0.1" });
  try {
    late.write(
      [
        `GET /api/sessions/${sessionId}/live?after=0 HTTP/1.1`,
        ...["Host: x", `Origin: ${ORIGIN}`, `Cookie: buildmoot=${ana.token}`],
        ...["Connection: Upgrade", "Upgrade: websocket"],
        ...[
          "Sec-WebSocket-Version: 13",
          `Sec-WebSocket-Key: ${"A".repeat(22)}==`,
        ],
        "\r\n",
      ].join("\r\n"),
    );
    await once(late, "data", { signal: AbortSignal.timeout(5000) });
    await client.query("COMMIT");
    await until(() => isStopped, "the backend does not stop");
  } finally {
    client.release(true);
    late.destroy();
    for (const socket of sockets) socket.destroy(); // so that a failure does not hang
    await stopping;
  }
});

test("nothing is missed when the backend loses its database connection", async (t) => {
  const { pool, ana, post, follow, until, reports } = await setup(t);
  const anas = follow(ana.token);
  await until(() => anas.state().isLoaded, "not loaded");
  await sleep(300);
  const { rowCount } = await pool.query(
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE 'LISTEN session%' AND datname = current_database()",
  );
  assert.equal(rowCount, 1);
  await post("while nobody listens");
  await until(() => anas.state().events.length === 2, "missed it");
  await sleep(200);
  await post("afterwards");
  await until(() => anas.state().events.length === 3, "no longer listens");
  assert.equal(reports.length, 1);
});

test("only signed-in members can listen, and only from Buildmoot's own page", async (t) => {
  const { ana, eve, url, open, listen } = await setup(t);
  const [good, other, nobody, site, noSite] = await Promise.all([
    listen(open(ana.token)),
    listen(open(eve.token)),
    listen(open("wrong")),
    listen(open(ana.token, url, 0, "https://evil.example")),
    listen(open(ana.token, url, 0, "")),
  ]);
  assert.match(good.received, /Goal/);
  assert.equal(other.code, 4404);
  for (const refused of [other, nobody, site, noSite]) {
    assert.equal(refused.received, "");
    assert.notEqual(refused.code, 0);
  }
});

test("someone who is removed or signs out hears nothing more", async (t) => {
  const { pool, ana, ben, post, open, listen, follow, until } = await setup(t);
  const anas = follow(ana.token);
  const second = await db.signIn(pool, { id: 1, login: "user1" });
  const sockets = [open(ben.token), open(second!)];
  // People are shown as present just before they get the history, so wait for the history itself.
  const started = sockets.map((socket) =>
    once(socket, "message", { signal: AbortSignal.timeout(5000) }),
  );
  const [bens, signedOut] = sockets.map(listen);
  await Promise.all(started);
  await until(() => anas.names() === "user1,user2", "Ben is not seen");
  await db.removePerson(pool, "Team", 2);
  await db.signOut(pool, second!);
  await post("secret");
  await until(() => anas.names() === "user1", "Ben is still shown");
  for (const [ended, code] of [
    [await bens!, 4404],
    [await signedOut!, 4401],
  ] as const) {
    assert.equal(ended.code, code);
    assert.match(ended.received, /Goal/);
    assert.ok(!ended.received.includes("secret"));
  }
  // Ana's page can hear that Ben left just before it gets the message.
  await until(() => anas.state().events.length === 2, "Ana heard nothing");
});

test("a page that is open hears at once that its person has another role", async (t) => {
  const { pool, ana, ben, sessionId, as, follow, until } = await setup(t);
  const bens = follow(ben.token);
  await until(() => bens.state().role === "editor", "the role is not known");
  const change = (role: Role) =>
    db.changeRole(pool, ana.actor.id, ana.workspaceId, 2, role);
  await change("viewer");
  await until(() => bens.state().role === "viewer", "the page heard nothing");
  await assert.rejects(db.stopAllRuns(pool, as(ben.actor)), db.NotAllowed);
  assert.equal(
    (await db.readEvents(pool, ben.actor.id, sessionId)).length,
    1, // a role is not part of the session
  );
  await change("maintainer");
  await until(() => bens.state().role === "maintainer", "not raised");
});

test("a browser that answers is kept, and leaves when it closes", async (t) => {
  const { pool, ana, open } = await setup(t, 200);
  const socket = open(ana.token);
  await new Promise((resolve) => (socket.onmessage = resolve));
  await sleep(700);
  assert.equal(socket.readyState, socket.OPEN);
  assert.equal((await pool.query("SELECT FROM presence")).rowCount, 1);
  socket.close();
  for (let i = 0; (await pool.query("SELECT FROM presence")).rowCount; i++) {
    assert.ok(i < 40, "still present");
    await sleep(50);
  }
});
