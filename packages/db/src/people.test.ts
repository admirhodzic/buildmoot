import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import * as db from "./index.ts";
import { addMember, createTestDatabase } from "./testing.ts";

async function setup(t: TestContext) {
  const { pool, drop } = await createTestDatabase();
  t.after(drop);
  await db.migrate(pool);
  return pool;
}
const account = (id: number, login = `user${id}`) => ({ id, login });

test("only invited people can sign in, and nothing is stored about others", async (t) => {
  const pool = await setup(t);
  assert.equal(await db.signIn(pool, account(1)), null);
  assert.equal((await pool.query("SELECT FROM person")).rowCount, 0);

  assert.deepEqual(await db.invite(pool, "Team", account(1)), {
    role: "owner",
    created: true,
  });
  assert.deepEqual(await db.invite(pool, "Team", account(2)), {
    role: "member",
    created: false,
  });
  const token = await db.signIn(pool, account(1));
  const me = await db.findSignedIn(pool, token!);
  assert.deepEqual(
    me?.workspaces.map(({ name, role }) => [name, role]),
    [["Team", "owner"]],
  );
  // The invitation is used up, and the person can come back.
  assert.ok(await db.signIn(pool, account(1)));
});

test("someone who takes over an invited person's old login cannot use the invitation", async (t) => {
  const pool = await setup(t);
  await db.invite(pool, "Team", account(1, "ana"));
  assert.equal(await db.signIn(pool, account(666, "ana")), null);
  const me = await db.findSignedIn(
    pool,
    (await db.signIn(pool, account(1, "ana-new")))!,
  );
  assert.equal(me?.login, "ana-new");
});

test("a sign-in ends when it is signed out or expires, and the token itself is not stored", async (t) => {
  const pool = await setup(t);
  const { token } = await addMember(pool, "Team", 1);
  const second = (await db.signIn(pool, account(1)))!;
  const { rows } = await pool.query("SELECT sign_in::text AS row FROM sign_in");
  assert.ok(!rows.some((r) => r.row.includes(token)));
  await db.signOut(pool, token);
  assert.equal(await db.findSignedIn(pool, token), null);
  assert.ok(await db.findSignedIn(pool, second));
  await pool.query("UPDATE sign_in SET expires_at = now()");
  assert.equal(await db.findSignedIn(pool, second), null);
  assert.equal(await db.findSignedIn(pool, "made-up"), null);
});

test("one workspace cannot read or change another's sessions", async (t) => {
  const pool = await setup(t);
  const ana = await addMember(pool, "Ana's", 1);
  const eve = await addMember(pool, "Eve's", 2);
  const sessionId = randomUUID();
  const as = (who: typeof ana) => ({
    sessionId,
    key: randomUUID(),
    actor: who.actor,
  });
  await db.createSession(pool, as(ana), ana.workspaceId, "Secret goal");

  assert.equal(
    (await db.listSessions(pool, ana.actor.id, ana.workspaceId)).length,
    1,
  );
  assert.deepEqual(
    await db.listSessions(pool, eve.actor.id, ana.workspaceId),
    [],
  );
  await assert.rejects(
    db.readEvents(pool, eve.actor.id, sessionId),
    db.SessionNotFound,
  );
  await assert.rejects(db.postMessage(pool, as(eve), "hi"), db.SessionNotFound);
  // Neither into Ana's workspace, nor by reusing her session's id in Eve's own.
  const fresh = { ...as(eve), sessionId: randomUUID() };
  await assert.rejects(
    db.createSession(pool, fresh, ana.workspaceId, "x"),
    db.SessionNotFound,
  );
  await assert.rejects(
    db.createSession(pool, as(eve), eve.workspaceId, "x"),
    db.SessionNotFound,
  );
  assert.equal((await db.readEvents(pool, ana.actor.id, sessionId)).length, 1);
});

test("removing someone cuts off their access at once, even while signed in", async (t) => {
  const pool = await setup(t);
  const ana = await addMember(pool, "Team", 1);
  const ben = await addMember(pool, "Team", 2);
  const request = { sessionId: randomUUID(), key: "k", actor: ana.actor };
  await db.createSession(pool, request, ana.workspaceId, "Goal");
  assert.equal(
    (await db.readEvents(pool, ben.actor.id, request.sessionId)).length,
    1,
  );

  assert.equal(await db.removePerson(pool, "Team", 2), true);
  await assert.rejects(
    db.readEvents(pool, ben.actor.id, request.sessionId),
    db.SessionNotFound,
  );
  assert.deepEqual((await db.findSignedIn(pool, ben.token))?.workspaces, []);
  assert.equal(await db.signIn(pool, account(2)), null);
  assert.equal(await db.removePerson(pool, "Team", 2), false);
});
