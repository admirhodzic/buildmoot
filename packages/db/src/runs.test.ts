import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { Actor, EventType } from "@buildmoot/shared";
import * as db from "./index.ts";
import { addMember, addProject, createTestDatabase } from "./testing.ts";

async function setup(t: TestContext) {
  const { pool, drop } = await createTestDatabase();
  t.after(drop);
  await db.migrate(pool);
  const { actor, workspaceId } = await addMember(pool, "Team", 1);
  const projectId = await addProject(pool, actor.id, workspaceId);
  const newSession = async () => {
    const sessionId = randomUUID();
    await db.createSession(
      pool,
      { sessionId, key: "create", actor },
      workspaceId,
      "Goal",
    );
    const request = (key: string = randomUUID()) => ({ sessionId, key, actor });
    const events = async (type?: EventType) =>
      (await db.readEvents(pool, actor.id, sessionId)).filter(
        (e) => !type || e.type === type,
      );
    return { sessionId, request, events };
  };
  await pool.query("INSERT INTO runner (id) VALUES ('r1'), ('r2')");
  return { pool, actor, workspaceId, projectId, newSession };
}
const done = {
  status: "done",
  problem: null,
  cost: 1200,
  sandboxSeconds: 9,
  changes: null,
} as const;

test("a run is started once, taken by one runner, and finished", async (t) => {
  const { pool, projectId, newSession } = await setup(t);
  const { request, events } = await newSession();
  const start = () => db.startRun(pool, request("same"), projectId, "Do it");
  const started = await Promise.all([start(), start(), start()]);
  assert.equal(new Set(started.map((r) => r.runId)).size, 1);
  assert.equal((await events("run.requested")).length, 1);
  const claims = await Promise.all(
    ["r1", "r2", "r1", "r2"].map((r) => db.claimRun(pool, r)),
  );
  const [job, ...others] = claims.filter((c) => c !== null);
  assert.equal(others.length, 0);
  assert.equal(job!.task, "Do it");
  const runner = claims.indexOf(job!) % 2 ? "r2" : "r1";
  const other = runner === "r1" ? "r2" : "r1";

  const text = { type: "run.text", payload: { text: "hello" } } as const;
  await db.recordProgress(pool, runner, job!, 1, text);
  await db.recordProgress(pool, runner, job!, 1, text); // did not hear back the first time
  assert.equal((await events("run.text")).length, 1);
  await assert.rejects(
    db.recordProgress(pool, other, job!, 2, text),
    db.RunEnded,
  );
  const changes = { files: 1, added: 1, removed: 0, patch: Buffer.from("x") };
  await assert.rejects(
    db.recordChanges(pool, other, job!, 2, changes),
    db.RunEnded,
  );
  await db.finishRun(pool, runner, job!, 3, done);
  await assert.rejects(
    db.recordProgress(pool, runner, job!, 4, text),
    db.RunEnded,
  );
  await assert.rejects(
    db.recordChanges(pool, runner, job!, 5, changes),
    db.RunEnded,
  );
  assert.equal((await events("run.changed")).length, 0);
  const finished = await events("run.finished");
  assert.deepEqual(
    finished.map((e) => e.payload),
    [{ runId: job!.id, ...done, code: "included" }],
  );
  assert.equal(finished[0]!.causedBy, job!.requestSeq);
});

test("a waiting run stops at once, and a running one when its runner sees it", async (t) => {
  const { pool, projectId, newSession } = await setup(t);
  const { request, events } = await newSession();
  const first = await db.startRun(pool, request(), projectId, "One");
  await db.stopRun(pool, request(), first.runId);
  assert.equal(await db.claimRun(pool, "r1"), null);
  assert.equal((await events("run.finished")).length, 1);

  await db.startRun(pool, request(), projectId, "Two");
  const job = (await db.claimRun(pool, "r1"))!;
  assert.equal(await db.isStopRequested(pool, "r1", job), false);
  await db.stopRun(pool, request(), job.id);
  await db.stopRun(pool, request(), job.id); // two people press Stop
  assert.equal(await db.isStopRequested(pool, "r1", job), true);
  assert.equal((await events("run.stop_requested")).length, 2);
  await db.finishRun(pool, "r1", job, 1, { ...done, status: "stopped" });
  await db.stopRun(pool, request(), job.id); // too late, and harmless
  assert.equal((await events("run.finished")).length, 2);
});

test("a run whose runner crashed fails once and can be retried", async (t) => {
  const { pool, projectId, newSession } = await setup(t);
  const { request, events } = await newSession();
  await db.startRun(pool, request(), projectId, "Do it");
  const job = (await db.claimRun(pool, "r1", 37))!;
  await assert.rejects(db.retryRun(pool, request(), job.id), db.RunNotFound);
  await db.failAbandonedRuns(pool);
  assert.equal((await events("run.finished")).length, 0);

  const usage = { type: "run.usage", payload: { cost: 700 } } as const;
  await db.recordProgress(pool, "r1", job, 1, usage);
  await pool.query(
    "UPDATE runner SET last_seen_at = now() - interval '2 minutes' WHERE id = 'r1'",
  );
  await pool.query(
    "UPDATE run SET started_at = now() - interval '5 minutes' WHERE id = $1",
    [job.id],
  );
  await Promise.all([1, 2, 3].map(() => db.failAbandonedRuns(pool)));
  const [end, ...more] = await events("run.finished");
  assert.equal(more.length, 0);
  assert.ok(end?.type === "run.finished" && end.payload.status === "failed");
  assert.equal(end.payload.cost, 700); // what it had cost when it was last heard of
  assert.equal(end.payload.sandboxSeconds, 180);
  const { rows } = await pool.query(
    "SELECT sandbox_cost_micros::int AS cost FROM run WHERE id = $1",
    [job.id],
  );
  assert.equal(rows[0].cost, 180 * 37); // for the server's operator only
  assert.ok(!("sandboxCost" in end.payload));
  await assert.rejects(db.finishRun(pool, "r1", job, 2, done), db.RunEnded); // it was only slow

  const retry = await db.retryRun(pool, request(), job.id);
  const again = (await db.claimRun(pool, "r2"))!;
  assert.equal(again.id, retry.runId);
  assert.equal(again.task, "Do it");
  const requested = (await events("run.requested")).at(-1)!;
  assert.ok(requested.type === "run.requested");
  assert.equal(requested.payload.retryOf, job.id);
});

test("a session says who is in it and which repository it uses", async (t) => {
  const { pool, actor, workspaceId, projectId, newSession } = await setup(t);
  const { request, sessionId } = await newSession();
  const ben = (await addMember(pool, "Team", 2)).actor;
  await db.postMessage(pool, { ...request(), actor: ben }, "hello");
  await pool.query("DELETE FROM member WHERE person_id = $1", [ben.id]);
  const before = await db.readSession(pool, actor.id, sessionId);
  assert.equal(before.workspace.id, workspaceId);
  assert.equal(before.projectId, null);
  // The names of people who left are still needed.
  assert.deepEqual(
    new Set(Object.keys(before.people)),
    new Set([actor.id, ben.id]),
  );
  await db.startRun(pool, request(), projectId, "Do it");
  const { projectId: used } = await db.readSession(pool, actor.id, sessionId);
  assert.equal(used, projectId);
});

test("disconnecting a repository ends the run that waits for it", async (t) => {
  const { pool, actor, projectId, newSession } = await setup(t);
  const { request, events } = await newSession();
  const { runId } = await db.startRun(pool, request(), projectId, "Do it");
  await db.disconnectProject(pool, actor.id, projectId);
  assert.equal(await db.claimRun(pool, "r1"), null);
  await db.failAbandonedRuns(pool);
  assert.equal((await events("run.finished")).length, 1);
  await assert.rejects(db.retryRun(pool, request(), runId), db.ProjectNotFound);
});

test("runs stay inside their workspace", async (t) => {
  const { pool, projectId, newSession } = await setup(t);
  const { request, sessionId } = await newSession();
  const eve = await addMember(pool, "Eve's", 2);
  const evesProject = await addProject(pool, eve.actor.id, eve.workspaceId);
  const { runId } = await db.startRun(pool, request(), projectId, "Do it");
  const asEve = () => ({ sessionId, key: randomUUID(), actor: eve.actor });
  for (const attempt of [
    () => db.startRun(pool, asEve(), projectId, "x"),
    () => db.stopRun(pool, asEve(), runId),
    () => db.retryRun(pool, asEve(), runId),
    () => db.readSession(pool, eve.actor.id, sessionId),
  ])
    await assert.rejects(attempt, db.SessionNotFound);
  const job = (await db.claimRun(pool, "r1"))!;
  const changes = { files: 1, added: 1, removed: 0, patch: Buffer.from("+x") };
  await db.finishRun(pool, "r1", job, 1, { ...done, changes });
  const read = (personId: string, session = sessionId) =>
    db.readChanges(pool, personId, session, runId);
  assert.equal(String(await read(request().actor.id)), "+x");
  await assert.rejects(read(eve.actor.id), db.RunNotFound);
  await db.createSession(
    pool,
    { sessionId: randomUUID(), key: "create", actor: eve.actor },
    eve.workspaceId,
    "Eve's",
  );
  // Another workspace's project, and another session's run.
  const second = await newSession();
  await assert.rejects(
    db.startRun(pool, second.request(), evesProject, "x"),
    db.ProjectNotFound,
  );
  await assert.rejects(
    db.stopRun(pool, second.request(), runId),
    db.RunNotFound,
  );
  await assert.rejects(
    read(request().actor.id, second.sessionId),
    db.RunNotFound,
  );
});

test("runners that ask at the same moment get different runs", async (t) => {
  const { pool, projectId, newSession } = await setup(t);
  for (let i = 0; i < 5; i++) {
    const { request } = await newSession();
    await db.startRun(pool, request(), projectId, "Do it");
  }
  // Opens the connections first, so that the claims really meet.
  await Promise.all(Array.from({ length: 10 }, () => pool.query("SELECT 1")));
  const claims = await Promise.all(
    Array.from({ length: 10 }, () => db.claimRun(pool, "r1")),
  );
  const ids = claims.flatMap((c) => (c ? [c.id] : []));
  assert.equal(new Set(ids).size, ids.length);
  // One that met another may come back with nothing, and asks again a second later.
  while (await db.claimRun(pool, "r1")) ids.push("later");
  assert.equal(ids.length, db.RUNS_PER_WORKSPACE);
});

test("a run accepts messages until its agent has them all, and none is lost", async (t) => {
  const { pool, projectId, newSession } = await setup(t);
  const { request, events } = await newSession();
  const { runId } = await db.startRun(pool, request(), projectId, "Do it");
  const send = (text: string, key?: string) =>
    db.sendToRun(pool, request(key), runId, text, false);
  await Promise.all([send("early", "same"), send("early", "same")]);
  const job = (await db.claimRun(pool, "r1"))!;
  assert.equal(job.owner, "user1");

  // People keep writing while the run tries to end.
  let accepted = 1;
  const writing = Promise.all(
    Array.from({ length: 30 }, (_, i) =>
      send(`${i}`).then(
        () => void accepted++,
        (error) => assert.ok(error instanceof db.RunClosed),
      ),
    ),
  );
  let given = job.requestSeq;
  let received = 0;
  assert.equal(await db.closeRun(pool, "r1", job, given), false);
  do {
    const messages = await db.readRunMessages(pool, job, given);
    received += messages.length;
    given = messages.at(-1)?.seq ?? given;
  } while (!(await db.closeRun(pool, "r1", job, given)));
  await writing;
  assert.equal(received, accepted);
  assert.equal((await events("message.posted")).length, accepted);

  await assert.rejects(send("late"), db.RunClosed);
  await assert.rejects(db.closeRun(pool, "r2", job, given), db.RunEnded);
});

test("a run that is being stopped takes no messages, and other sessions cannot reach it", async (t) => {
  const { pool, projectId, newSession } = await setup(t);
  const [mine, other] = [await newSession(), await newSession()];
  const { runId } = await db.startRun(pool, mine.request(), projectId, "Do it");
  await assert.rejects(
    db.sendToRun(pool, other.request(), runId, "Hi", false),
    db.RunNotFound,
  );
  await db.claimRun(pool, "r1");
  await db.stopRun(pool, mine.request(), runId);
  await assert.rejects(
    db.sendToRun(pool, mine.request(), runId, "Hi", false),
    db.RunClosed,
  );
});

test("only its owner steers a locked run, and it can be handed over", async (t) => {
  const {
    pool,
    actor: ana,
    workspaceId,
    projectId,
    newSession,
  } = await setup(t);
  const [ben, cy, vic, eve] = [
    (await addMember(pool, "Team", 2)).actor,
    (await addMember(pool, "Team", 3)).actor,
    (await addMember(pool, "Team", 4)).actor,
    (await addMember(pool, "Other", 5)).actor,
  ];
  await db.changeRole(pool, ana.id!, workspaceId, 4, "viewer");
  const { sessionId, events } = await newSession();
  const by = (actor: Actor) => ({ sessionId, key: randomUUID(), actor });
  const { runId } = await db.startRun(pool, by(ben), projectId, "Do it");
  const other = await db.startRun(pool, by(cy), projectId, "Other");
  const send = (who: Actor, text = "Hi") =>
    db.sendToRun(pool, by(who), runId, text, false);
  const refused = (attempt: Promise<unknown>, message?: RegExp) =>
    assert.rejects(attempt, (e: Error) => {
      if (message) assert.match(e.message, message);
      return e instanceof db.RunLocked;
    });

  await send(cy); // everyone who may work can, at first
  await assert.rejects(send(vic), db.NotAllowed);
  await refused(db.lockRun(pool, by(cy), runId), /user2 owns this run/);
  await refused(db.lockRun(pool, by(ana), runId), /user2 owns this run/);
  await db.lockRun(pool, by(ben), runId);
  await db.lockRun(pool, by(ben), runId); // twice is once
  assert.equal((await events("run.locked")).length, 1);
  await send(ben);
  for (const who of [ana, cy]) {
    await refused(send(who));
    await refused(db.stopRun(pool, by(who), runId));
  }
  await refused(db.unlockRun(pool, by(cy), runId));
  await db.postMessage(pool, by(cy), "I would do it like this"); // people still talk
  await db.stopAllRuns(pool, by(ana));
  assert.deepEqual(
    (await events("run.finished")).map((e) => (e.payload as any).runId),
    [other.runId],
  );

  const give = (who: Actor, to: Actor) =>
    db.handOverRun(pool, by(who), runId, to.id!);
  await refused(give(cy, cy), /user2 owns/);
  await refused(give(ben, vic), /Only editors/);
  await refused(give(ben, eve), /not in the workspace/);
  await give(ben, cy);
  await refused(send(ben));
  await send(cy, "Go on");
  const job = (await db.claimRun(pool, "r1"))!;
  assert.deepEqual([job.owner, job.askedBy], ["user3", "user2"]);

  // Its agent hears of the new owner. An admin helps when the owner is away.
  const { rows } = await pool.query("SELECT last_seq FROM session");
  await give(ana, ben);
  const messages = await db.readRunMessages(pool, job, rows[0].last_seq);
  assert.equal(messages[0]!.from, "the Buildmoot system");
  assert.match(messages[0]!.text, /^user2 owns this run now/);
  assert.equal(messages.length, 1);
  await db.unlockRun(pool, by(ana), runId);
  await send(cy);

  await db.lockRun(pool, by(ben), runId);
  await db.finishRun(pool, "r1", job, 1, done);
  await refused(give(ben, cy), /has ended/);
  // The lock was for the run. What it did is for everyone who may work.
  await db.retryRun(pool, by(cy), runId).catch((e: Error) => {
    assert.ok(!(e instanceof db.RunLocked));
  });
});

test("nothing starts in the name of someone who may not work any more", async (t) => {
  const {
    pool,
    actor: ana,
    workspaceId,
    projectId,
    newSession,
  } = await setup(t);
  const { actor: ben } = await addMember(pool, "Team", 2);
  await pool.query("UPDATE project SET auto_review = true");
  const { sessionId, events } = await newSession();
  const changes = { files: 1, added: 1, removed: 0, patch: Buffer.from("x") };
  for (const [role, runs] of [
    ["editor", 2],
    ["viewer", 3],
  ] as const) {
    await db.changeRole(pool, ana.id!, workspaceId, 2, "editor");
    const request = { sessionId, key: randomUUID(), actor: ben };
    await db.startRun(pool, request, projectId, "Do it");
    const job = (await db.claimRun(pool, "r1"))!;
    const payload = { commit: "a".repeat(40) };
    await db.recordProgress(pool, "r1", job, 1, {
      ...({ type: "run.started", payload } as const),
    });
    await db.changeRole(pool, ana.id!, workspaceId, 2, role);
    await db.finishRun(pool, "r1", job, 2, { ...done, changes });
    assert.equal((await events("run.requested")).length, runs);
    await pool.query(
      "UPDATE run SET status = 'failed' WHERE status = 'queued'",
    );
  }
});
