import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { Actor } from "@buildmoot/shared";
import {
  createSession,
  KeyReused,
  listSessions,
  migrate,
  postMessage,
  readEvents,
  readSession,
  runCommand,
  SessionExists,
  SessionNotFound,
} from "./index.ts";
import { addMember, createTestDatabase } from "./testing.ts";

async function setup(t: TestContext) {
  const { pool, connect, drop } = await createTestDatabase();
  t.after(drop);
  await migrate(pool);
  const { workspaceId, actor: ana } = await addMember(pool, "Team", 1);
  const { actor: ben } = await addMember(pool, "Team", 2);
  const sessionId = randomUUID();
  await createSession(
    pool,
    { sessionId, key: "create", actor: ana },
    workspaceId,
    "Fix the login page",
  );
  const as = (actor: Actor, key: string = randomUUID()) => ({
    sessionId,
    key,
    actor,
  });
  const seqs = async () =>
    (await readEvents(pool, ana.id, sessionId)).map((e) => e.seq);
  return { pool, connect, workspaceId, ana, ben, sessionId, as, seqs };
}
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

test("100 simultaneous writes leave no gaps or duplicates", async (t) => {
  const { pool, connect, as, sessionId, ana, ben } = await setup(t);
  // Two pools stand in for the backend and the runner.
  const pools = [pool, connect()];
  const results = await Promise.all(
    upTo(100).map((n) =>
      postMessage(pools[n % 2]!, as(n % 3 ? ana : ben), `message ${n}`),
    ),
  );
  const events = await readEvents(pool, ana.id, sessionId);
  assert.deepEqual(
    events.map((e) => e.seq),
    upTo(101),
  );
  // Each writer was told the number its own message got.
  for (const [i, { seq }] of results.entries()) {
    assert.deepEqual(events[seq - 1]?.payload, { text: `message ${i + 1}` });
    assert.deepEqual(events[seq - 1]?.actor, (i + 1) % 3 ? ana : ben);
  }
});

test("a repeated command has no second effect, even when the repeats arrive together", async (t) => {
  const { pool, as, seqs, ana, ben } = await setup(t);
  const once = as(ana);
  const results = await Promise.all(
    upTo(20).map(() => postMessage(pool, once, "hello")),
  );
  assert.deepEqual(new Set(results.map((r) => r.seq)), new Set([2]));
  await postMessage(pool, as(ben), "later");
  assert.deepEqual(await postMessage(pool, once, "hello"), { seq: 2 });
  assert.deepEqual(await seqs(), [1, 2, 3]);
});

test("a key cannot be reused for a different request or by someone else", async (t) => {
  const { pool, as, seqs, ana, ben } = await setup(t);
  await postMessage(pool, as(ana, "k"), "hello");
  await assert.rejects(
    postMessage(pool, as(ana, "k"), "something else"),
    KeyReused,
  );
  await assert.rejects(postMessage(pool, as(ben, "k"), "hello"), KeyReused);
  assert.deepEqual(await seqs(), [1, 2]);
});

test("state and events are saved together or not at all", async (t) => {
  const { pool, as, sessionId, seqs, ana } = await setup(t);
  const goal = async () =>
    (await pool.query("SELECT goal FROM session WHERE id = $1", [sessionId]))
      .rows[0].goal;
  const change = (fail: boolean) =>
    runCommand(
      pool,
      { ...as(ana, "change"), name: "test", input: {} },
      async (c) => {
        await c.client.query(
          "UPDATE session SET goal = 'New goal' WHERE id = $1",
          [sessionId],
        );
        const seq = await c.append(
          "message.posted",
          { text: "Goal changed" },
          1,
        );
        if (fail) throw new Error("failed late");
        return { seq };
      },
    );
  await assert.rejects(change(true), /failed late/);
  assert.equal(await goal(), "Fix the login page");
  assert.deepEqual(await seqs(), [1]);
  // The failed attempt used up neither its key nor a number.
  assert.deepEqual(await change(false), { seq: 2 });
  assert.equal(await goal(), "New goal");
  assert.equal((await readEvents(pool, ana.id, sessionId, 1))[0]?.causedBy, 1);
});

test("creating a session can be repeated, but its id cannot be taken again", async (t) => {
  const { pool, as, seqs, ana, ben, workspaceId } = await setup(t);
  assert.deepEqual(
    await createSession(
      pool,
      as(ana, "create"),
      workspaceId,
      "Fix the login page",
    ),
    { seq: 1 },
  );
  await assert.rejects(
    createSession(pool, as(ben), workspaceId, "Another goal"),
    SessionExists,
  );
  assert.deepEqual(await seqs(), [1]);

  const request = { sessionId: randomUUID(), key: "create", actor: ana };
  await Promise.all(
    upTo(10).map(() => createSession(pool, request, workspaceId, "New")),
  );
  assert.equal((await readEvents(pool, ana.id, request.sessionId)).length, 1);
});

test("a chat has no goal, and is called what was first said in it", async (t) => {
  const { pool, ana, workspaceId } = await setup(t);
  const chat = { sessionId: randomUUID(), key: "create", actor: ana };
  await createSession(pool, chat, workspaceId, " \n");
  const name = async () =>
    (await listSessions(pool, ana.id, workspaceId)).find(
      (s) => s.id === chat.sessionId,
    )?.name;
  assert.equal(await name(), "");
  for (const text of ["Shall we add printing?", "Yes"])
    await postMessage(pool, { ...chat, key: text }, text);
  assert.equal(await name(), "Shall we add printing?");
  const details = await readSession(pool, ana.id, chat.sessionId);
  assert.deepEqual([details.goal.trim(), details.projectId], ["", null]);
});

test("events can be read in parts and stay inside their session", async (t) => {
  const { pool, as, sessionId, ana, ben, workspaceId } = await setup(t);
  for (const text of ["a", "b", "c"]) await postMessage(pool, as(ana), text);
  const other = { sessionId: randomUUID(), key: "create", actor: ben };
  await createSession(pool, other, workspaceId, "Other");
  const read = async (after: number, limit?: number) =>
    (await readEvents(pool, ana.id, sessionId, after, limit)).map((e) => e.seq);
  assert.deepEqual(await read(0, 2), [1, 2]);
  assert.deepEqual(await read(2), [3, 4]);
  assert.deepEqual(await read(4), []);
  assert.deepEqual((await readEvents(pool, ben.id, other.sessionId)).length, 1);
  const missing = { sessionId: randomUUID(), key: "k", actor: ana };
  await assert.rejects(postMessage(pool, missing, "hello"), SessionNotFound);
});

test("the log refuses changes", async (t) => {
  const { pool } = await setup(t);
  await assert.rejects(
    pool.query("UPDATE event SET actor_id = 'x'"),
    /append-only/,
  );
  await assert.rejects(pool.query("DELETE FROM event"), /append-only/);
});

test("text that PostgreSQL cannot store is repaired, and the repeat still matches", async (t) => {
  const { pool, as, sessionId, ana } = await setup(t);
  const once = as(ana);
  const text = "a\0b\uD800c 👋";
  assert.deepEqual(await postMessage(pool, once, text), { seq: 2 });
  assert.deepEqual(await postMessage(pool, once, text), { seq: 2 });
  const [event] = await readEvents(pool, ana.id, sessionId, 1);
  assert.deepEqual(event?.payload, { text: "a\uFFFDb\uFFFDc 👋" });
});
