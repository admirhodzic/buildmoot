import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { Actor, SessionEvent } from "@buildmoot/shared";
import * as db from "./index.ts";
import {
  addMember,
  addProject,
  createTestDatabase,
  joinWork,
} from "./testing.ts";

/** A session whose tasks are approved, and a runner that does what the test says. */
async function setup(t: TestContext) {
  const { pool, drop } = await createTestDatabase();
  t.after(drop);
  await db.migrate(pool);
  await pool.query("INSERT INTO runner (id) VALUES ('r1')");
  const ana = (await addMember(pool, "Team", 1)).actor;
  const { actor: ben, workspaceId } = await addMember(pool, "Team", 2);
  const projectId = await addProject(pool, ana.id, workspaceId);
  const [claude] = await db.listAgents(pool, ana.id, workspaceId);
  const newSession = async () => {
    const sessionId = randomUUID();
    const by = (actor: Actor) => ({ sessionId, key: randomUUID(), actor });
    await db.createSession(pool, by(ana), workspaceId, "Goal");
    const add = async (title: string, waitsFor: string[] = []) => {
      const fields = {
        ...{ title, description: "", checks: [], files: [], waitsFor },
        ...{ responsible: null, agentId: claude!.id },
      };
      const { taskId } = await db.createTask(pool, by(ana), fields);
      await db.approvePlan(pool, by(ana), [{ taskId, version: 1 }]);
      return taskId;
    };
    const start = (id: string, actor = ana) =>
      db.startTask(pool, by(actor), id, 1, projectId);
    const events = () => db.readEvents(pool, ana.id, sessionId);
    return { sessionId, by, add, start, events };
  };
  const claim = () => db.claimRun(pool, "r1");
  /** Takes the next run and lets it begin on this commit. */
  const work = async () => {
    const job = (await claim())!;
    assert.ok(job, "nothing waits");
    const payload = { commit: "a".repeat(40) };
    await db.recordProgress(pool, "r1", job, 1, {
      ...({ type: "run.started", payload } as const),
    });
    return job;
  };
  const finish = (
    job: db.RunJob,
    patch: string,
    status: "done" | "failed" = "done",
  ) =>
    db.finishRun(pool, "r1", job, 2, {
      ...{ status, problem: null, cost: 0, sandboxSeconds: 0 },
      changes: { files: 1, added: 1, removed: 0, patch: Buffer.from(patch) },
    });
  const join = (job: db.RunJob, patch: string) =>
    joinWork(pool, { sessionId: job.sessionId, actor: ana }, job.id, patch);
  return {
    ...{ pool, ana, ben, projectId, newSession, claim, work, finish, join },
  };
}
const codes = (events: SessionEvent[]) =>
  events.flatMap((e) => (e.type === "run.finished" ? [e.payload.code] : []));

test("three runs of a workspace work at once, and a fourth waits for its turn", async (t) => {
  const { pool, newSession, claim, finish } = await setup(t);
  const [one, two] = [await newSession(), await newSession()];
  const ids = [];
  for (const title of ["A", "B", "C"]) ids.push(await one.add(title));
  for (const id of ids) await one.start(id);
  await two.start(await two.add("D"));
  await assert.rejects(one.start(ids[0]!), db.RunActive); // each task only once

  // Opens the connections first, so that the claims really meet.
  await Promise.all(Array.from({ length: 8 }, () => pool.query("SELECT 1")));
  const claims = await Promise.all(Array.from({ length: 8 }, claim));
  const jobs = claims.filter((job) => job !== null);
  assert.deepEqual(jobs.map((job) => job.task).toSorted(), ["A", "B", "C"]);
  assert.equal(await claim(), null);

  // Another workspace has its own three.
  const eve = await addMember(pool, "Other", 3);
  const other = await addProject(pool, eve.actor.id, eve.workspaceId);
  const sessionId = randomUUID();
  const by = () => ({ sessionId, key: randomUUID(), actor: eve.actor });
  await db.createSession(pool, by(), eve.workspaceId, "Goal");
  await db.startRun(pool, by(), other, "E");
  assert.equal((await claim())?.task, "E");
  assert.equal(await claim(), null);

  await finish(jobs[0]!, "", "failed");
  assert.equal((await claim())?.task, "D");
  assert.equal(await claim(), null);
});

test("finished work is not part of the session's code before a person approves it", async (t) => {
  const { pool, ana, newSession, work, finish, join } = await setup(t);
  const { add, start, by, events, sessionId } = await newSession();
  const [a, b, c] = [await add("A"), await add("B"), await add("C")];
  for (const id of [a, b, c]) await start(id);
  const [first, second, third] = [await work(), await work(), await work()];
  await finish(second, "b");
  await finish(first, "a");
  await finish(third, ""); // only looked at something, so there is nothing to approve
  assert.deepEqual(codes(await events()), ["separate", "separate", "included"]);
  const publish = (run: db.RunJob) =>
    db.requestPullRequest(pool, by(ana), run.id, "Title", "http://x");
  await assert.rejects(publish(first), /not part of the session’s code yet/);
  await assert.rejects(start(a), /Approve its work or send it back/);
  await assert.rejects(start(c), /already done/);
  assert.equal(await db.claimMerge(pool, "r1"), null);

  await join(second, "b");
  await start(await add("D"));
  const next = await work();
  assert.equal(next.continues, second.id);
  const said = await db.readConversation(pool, next);
  assert.deepEqual(
    said.flatMap((s) => (s.status ? [s.isInCode] : [])),
    [true, false, true],
  );
  await join(first, "b and a");
  await assert.rejects(publish(second), /More work has joined/);
  await publish(first);
  const read = async (run: db.RunJob) => [
    String(await db.readChanges(pool, ana.id, sessionId, run.id)),
    String(await db.readCode(pool, ana.id, sessionId, run.id)),
  ];
  assert.deepEqual(await read(first), ["a", "b and a"]);
  await assert.rejects(read(next), db.RunNotFound);
});

test("a task starts by itself once what it waits for is part of the code", async (t) => {
  const s = await setup(t);
  const { pool, ana, ben, projectId, newSession, claim, work, finish } = s;
  const { join } = s;
  const { add, start, by, events } = await newSession();
  const [a, b] = [await add("A"), await add("B")];
  const c = await add("C", [a, b]);
  const d = await add("D", [c]);
  const seen = [d, c, b, a].map((taskId) => ({ taskId, version: 1 }));
  const { tasks } = await db.startTasks(pool, by(ben), seen, projectId);
  assert.deepEqual(
    tasks.map((x) => x.runId !== null),
    [true, true, false, false],
  );
  const [first, second] = [await work(), await work()];
  assert.equal(await claim(), null);
  await finish(first, "a");
  await finish(second, "b");
  await join(first, "a");
  assert.equal(await claim(), null); // B waits for a person
  await join(second, "a and b");

  const third = await work();
  assert.equal(third.task, "C");
  assert.equal(third.owner, "user2"); // Ben wanted it, although Ana's run made it possible
  const all = await events();
  const requested = all.findLast((e) => e.type === "run.requested")!;
  assert.deepEqual(requested.actor, ben);
  assert.equal(all[requested.causedBy! - 1]!.type, "merge.finished");
  await finish(third, "", "failed");
  assert.equal(await claim(), null); // D still waits
  await db.retryRun(pool, by(ana), third.id);
  const again = await work();
  await finish(again, "c");
  await join(again, "a, b and c");
  assert.equal((await work()).task, "D");
});

test("a start that waits can be cancelled, needs an approval, and says why it cannot happen", async (t) => {
  const s = await setup(t);
  const { pool, ana, ben, newSession, claim, work, finish } = s;
  const { add, start, by, events } = await newSession();
  const a = await add("A");
  const [b, c, d] = [
    await add("B", [a]),
    await add("C", [a]),
    await add("D", [a]),
  ];
  for (const id of [a, b, c]) await start(id);
  await start(b); // twice is once
  await start(d, ben);
  await db.cancelStart(pool, by(ana), b);
  await db.cancelStart(pool, by(ben), b);
  // C is edited, so it waits for an approval too.
  const { agentId } = (await events()).find((e) => e.type === "task.created")!
    .payload as { agentId: string };
  const news = {
    ...{ title: "C2", description: "", checks: [], files: [] },
    ...{ responsible: null, agentId, waitsFor: [a] },
  };
  await db.changeTask(pool, by(ana), c, 1, news);
  await pool.query("UPDATE member SET role = 'viewer' WHERE person_id = $1", [
    ben.id,
  ]);
  const first = await work();
  await finish(first, "a");
  await s.join(first, "a");
  assert.equal(await claim(), null);
  const last = (await events()).at(-1)!;
  assert.ok(last.type === "task.start_cancelled" && last.payload.taskId === d);
  assert.match(last.payload.problem!, /may not start work/);
  await db.approvePlan(pool, by(ana), [{ taskId: c, version: 2 }]);
  assert.equal((await work()).task, "C2");
  const types = (await events()).map((e) => e.type);
  assert.equal(types.filter((x) => x === "task.start_requested").length, 3);
  assert.equal(types.filter((x) => x === "task.start_cancelled").length, 2);
});

test("a missing key or repository does not undo the work that came before", async (t) => {
  const { pool, newSession, claim, work, finish, join } = await setup(t);
  const { add, start, events } = await newSession();
  const a = await add("A");
  for (const id of [a, await add("B", [a])]) await start(id);
  const job = await work();
  await pool.query("DELETE FROM provider_key");
  await finish(job, "a");
  await join(job, "a");
  const all = await events();
  const last = all.at(-1)!;
  assert.ok(last.type === "task.start_cancelled");
  assert.match(last.payload.problem!, /no key/);
  assert.ok(all.some((e) => e.type === "merge.finished"));
  assert.equal(await claim(), null);
});

test("only the newest attempt at a task can be tried again", async (t) => {
  const { pool, ana, newSession, work, finish } = await setup(t);
  const { add, start, by } = await newSession();
  const a = await add("A");
  await start(a);
  const first = await work();
  await finish(first, "", "failed");
  await start(await add("B")); // another task does not matter
  await db.retryRun(pool, by(ana), first.id);
  await assert.rejects(db.retryRun(pool, by(ana), first.id), db.RunNotFound);
});

test("a message reaches only the run it is for, and a task that starts again keeps it", async (t) => {
  const { pool, ana, ben, newSession, work, finish } = await setup(t);
  const { add, start, by, events } = await newSession();
  const [a, b] = [await add("A"), await add("B")];
  for (const id of [a, b]) await start(id);
  const [first, second] = [await work(), await work()];
  const tell = (run: db.RunJob, text: string) =>
    db.sendToRun(pool, by(ben), run.id, text, false);
  await tell(first, "for A");
  await tell(second, "for B");
  const got = async (run: db.RunJob) =>
    (await db.readRunMessages(pool, run, 0)).map((m) => m.text);
  assert.deepEqual(
    [await got(first), await got(second)],
    [["for A"], ["for B"]],
  );

  await finish(first, "a");
  await finish(second, "", "failed");
  await start(b);
  const again = await work();
  const before = async (run: db.RunJob) =>
    (await db.readRetriedMessages(pool, run)).map((m) => m.text);
  assert.deepEqual(await before(again), ["for B"]);
  await finish(again, "", "failed");

  // Once the task says something else, what was said about the old one is only background.
  const { agentId } = (await events()).find((e) => e.type === "task.created")!
    .payload as { agentId: string };
  const news = {
    ...{ title: "B2", description: "", checks: [], files: [] },
    ...{ responsible: null, agentId, waitsFor: [] },
  };
  await db.changeTask(pool, by(ana), b, 1, news);
  await db.approvePlan(pool, by(ana), [{ taskId: b, version: 2 }]);
  const { rows } = await pool.query("SELECT id FROM project");
  await db.startTask(pool, by(ana), b, 2, rows[0].id);
  assert.deepEqual(await before(await work()), []);
});

test("all runs of a session can be stopped at once, and nothing starts by itself after that", async (t) => {
  const { pool, ben, newSession, claim, work, finish } = await setup(t);
  const [one, two] = [await newSession(), await newSession()];
  const a = await one.add("A");
  for (const id of [a, await one.add("B")]) await one.start(id);
  await one.start(await one.add("C", [a]));
  await two.start(await two.add("D"));
  const [first, second] = [await work(), await work()];
  await one.start(await one.add("E")); // waits behind D
  const stop = one.by(ben);
  await db.stopAllRuns(pool, stop);
  const count = (await one.events()).length;
  await db.stopAllRuns(pool, stop); // the same request again
  await db.stopAllRuns(pool, one.by(ben)); // and once more
  const all = await one.events();
  assert.equal(all.length, count);
  const stopped = all.filter((e) => e.type === "run.stop_requested");
  assert.equal(stopped.length, 3);
  assert.ok(stopped.every((e) => e.actor.id === ben.id));
  assert.equal(all.filter((e) => e.type === "task.start_cancelled").length, 1);
  await finish(first, "a"); // it was faster than the stop
  await finish(second, "", "failed");
  assert.equal((await claim())?.task, "D"); // another session goes on
  assert.equal(await claim(), null);
});
