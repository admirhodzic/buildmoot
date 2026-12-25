import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { Actor } from "@buildmoot/shared";
import * as db from "./index.ts";
import {
  addMember,
  addProject,
  createTestDatabase,
  testVault,
} from "./testing.ts";

async function setup(t: TestContext) {
  const { pool, drop } = await createTestDatabase();
  t.after(drop);
  await db.migrate(pool);
  await pool.query("INSERT INTO runner (id) VALUES ('r1'), ('r2')");
  const { actor: ana, workspaceId } = await addMember(pool, "Team", 1);
  const ben = (await addMember(pool, "Team", 2)).actor;
  const projectId = await addProject(pool, ana.id, workspaceId);
  const [claude, codex] = await db.listAgents(pool, ana.id, workspaceId);
  const sessionId = randomUUID();
  const by = (actor: Actor = ana) => ({ sessionId, key: randomUUID(), actor });
  await db.createSession(pool, by(), workspaceId, "Goal");
  const events = () => db.readEvents(pool, ana.id, sessionId);
  let step = 0;
  const finish = (
    job: db.RunJob,
    result: Partial<Parameters<typeof db.finishRun>[4]> = {},
  ) =>
    db.finishRun(pool, "r1", job, ++step, {
      ...{ status: "done", problem: null, cost: 0, sandboxSeconds: 0 },
      changes: { files: 1, added: 1, removed: 0, patch: Buffer.from("x") },
      ...result,
    });
  const claim = async () => {
    const job = (await db.claimRun(pool, "r1"))!;
    assert.ok(job, "nothing waits");
    const payload = { commit: "c" };
    const started = { type: "run.started", payload } as const;
    await db.recordProgress(pool, "r1", job, ++step, started);
    return job;
  };
  /** A task that its agent has finished. */
  const work = async (task: string, result = {}) => {
    await db.startRun(pool, by(), projectId, task, claude!.id);
    const job = await claim();
    await finish(job, result);
    return job;
  };
  const approve = (job: db.RunJob, actor = ana) =>
    db.approveWork(pool, by(actor), job.id);
  const joined = (patch = "all"): db.MergeResult => ({
    ...{ result: "joined", checked: true, commit: "c" },
    changes: { files: 1, added: 1, removed: 0, patch: Buffer.from(patch) },
  });
  /** What happened to approved work, in order. */
  const outcomes = async () =>
    (await events()).flatMap((e) =>
      e.type === "merge.finished" ? [[e.payload.runId, e.payload.result]] : [],
    );
  const lose = (runner: string) =>
    pool.query(
      "UPDATE runner SET last_seen_at = now() - interval '2 minutes' WHERE id = $1",
      [runner],
    );
  return {
    ...{ pool, ana, ben, workspaceId, projectId, sessionId, claude, codex },
    ...{ by, events, finish, claim, work, approve, joined, outcomes, lose },
  };
}

test("tasks approved at the same moment are combined one after another", async (t) => {
  const s = await setup(t);
  const { pool, work, approve, joined } = s;
  const jobs = [await work("A"), await work("B"), await work("C")];
  await Promise.all([
    ...jobs.map((job) => approve(job)),
    approve(jobs[0]!, s.ben), // two people press the same button
  ]);
  t.mock.method(Date, "now", () => 1); // so that everything happens in the same moment
  const order = [];
  let head: string | null = null;
  for (let i = 0; i < 3; i++) {
    const claims = await Promise.all(
      ["r1", "r2", "r1", "r2"].map((id) => db.claimMerge(pool, id)),
    );
    const taken = claims.filter((job) => job !== null);
    assert.equal(taken.length, 1);
    const [job] = taken;
    assert.equal(job!.head === null, i === 0);
    assert.notEqual(job!.head, i === 0 ? "" : head); // each one starts from the one before
    head = job!.head;
    const runner = claims.indexOf(job!) % 2 ? "r2" : "r1";
    await assert.rejects(
      db.finishMerge(pool, runner === "r1" ? "r2" : "r1", job!, joined()),
      db.MergeEnded,
    );
    await db.finishMerge(pool, runner, job!, joined(`${i}`));
    await db.finishMerge(pool, runner, job!, joined(`${i}`)); // did not hear back the first time
    order.push(job!.runId);
  }
  assert.equal(await db.claimMerge(pool, "r1"), null);
  assert.deepEqual(order.toSorted(), jobs.map((job) => job.id).toSorted());
  const approvals = (await s.events()).flatMap((e) =>
    e.type === "work.approved" ? [e.payload.runId] : [],
  );
  assert.deepEqual(order, approvals);
  const { rows } = await pool.query(
    `WITH RECURSIVE part AS (SELECT s.*, 1 AS n FROM code_step s JOIN session_code ON step_id = id
       UNION ALL SELECT s.*, n + 1 FROM code_step s JOIN part ON s.id = part.previous)
     SELECT run_id, convert_from(patch, 'UTF8') AS patch FROM part ORDER BY n DESC`,
  );
  assert.deepEqual(
    rows,
    order.map((run_id, i) => ({ run_id, patch: `${i}` })),
  );
  await assert.rejects(approve(jobs[0]!), /already part of/);
});

test("a runner that stops in the middle neither loses nor repeats a task", async (t) => {
  const s = await setup(t);
  const { pool, work, approve, joined, outcomes, lose } = s;
  const [a, b] = [await work("A"), await work("B")];
  await approve(a);
  await approve(b);
  const first = (await db.claimMerge(pool, "r1"))!;
  await db.requeueAbandonedMerges(pool); // its runner is still there
  assert.equal(await db.claimMerge(pool, "r2"), null);
  await lose("r1");
  await Promise.all([1, 2].map(() => db.requeueAbandonedMerges(pool)));
  // The first runner was only slow, and comes back too late.
  await assert.rejects(
    db.finishMerge(pool, "r1", first, joined()),
    db.MergeEnded,
  );
  const second = (await db.claimMerge(pool, "r2"))!;
  assert.deepEqual([second.runId, second.head], [a.id, null]); // still before B
  await assert.rejects(
    db.finishMerge(pool, "r1", first, joined()),
    db.MergeEnded,
  );
  await db.finishMerge(pool, "r2", second, joined());

  // One that is asked to stop hands its work back at once.
  const third = (await db.claimMerge(pool, "r2"))!;
  await db.releaseMerge(pool, "r2", third);
  const fourth = (await db.claimMerge(pool, "r2"))!;
  assert.deepEqual([fourth.runId, fourth.attempt], [b.id, 1]);
  await db.finishMerge(pool, "r2", fourth, joined());
  assert.deepEqual(await outcomes(), [
    [a.id, "joined"],
    [b.id, "joined"],
  ]);

  // Work that stops its runner every time does not hold up the others for ever.
  const c = await work("C");
  await approve(c);
  for (let i = 0; i < 3; i++) {
    assert.ok(await db.claimMerge(pool, "r1"));
    await db.requeueAbandonedMerges(pool);
  }
  assert.equal(await db.claimMerge(pool, "r1"), null);
  assert.deepEqual((await outcomes()).at(-1), [c.id, "problem"]);
  await approve(c); // a person can still try again
  assert.ok(await db.claimMerge(pool, "r2"));
});

test("work that fails goes back to its agent with the reason, and needs a new approval", async (t) => {
  const s = await setup(t);
  const { pool, ben, work, approve, claim, finish, joined, events } = s;
  const [a, b] = [await work("A"), await work("B")];
  await approve(a);
  await db.finishMerge(
    ...([pool, "r1", (await db.claimMerge(pool, "r1"))!, joined("a")] as const),
  );
  const code = async () =>
    (await pool.query("SELECT step_id FROM session_code")).rows[0].step_id;
  const before = await code();

  await approve(b, ben);
  await assert.rejects(
    db.reviseWork(pool, s.by(), b.id, "Wait"),
    /about to join/,
  );
  await db.finishMerge(pool, "r1", (await db.claimMerge(pool, "r1"))!, {
    ...{ result: "checks", output: "1 test failed" },
  });
  assert.equal(await code(), before);
  await assert.rejects(approve(b), /worked on this task again/);
  const second = await claim();
  assert.deepEqual(
    [second.revises, second.owner, second.task, second.base],
    [b.id, "user2", "B", before],
  );
  const asked = (await events()).findLast((e) => e.type === "run.requested")!;
  assert.equal(asked.payload.because, "checks");
  assert.deepEqual(await db.readSetback(pool, b.id), {
    ...{ result: "checks", output: "1 test failed" },
  });
  const [other] = await db.readJoined(pool, second.base, b.id);
  assert.equal(other!.task, "A"); // it joined after B had begun
  assert.deepEqual(await db.readJoined(pool, second.base, second.id), []);

  // A retry starts from the same earlier work.
  await finish(second, { status: "failed", problem: "x", changes: null });
  await db.retryRun(pool, s.by(), second.id);
  const third = await claim();
  assert.equal(third.revises, b.id);
  const since = { files: 1, added: 2, removed: 1, patch: Buffer.from("news") };
  const changes = { files: 1, added: 3, removed: 0, patch: Buffer.from("b2") };
  await finish(third, { changes: { ...changes, since } });
  assert.deepEqual((await events()).at(-1)!.payload, {
    ...{ runId: third.id, status: "done", problem: null },
    ...{ cost: 0, sandboxSeconds: 0, code: "separate" },
    changes: { files: 1, added: 3, removed: 0 },
    since: { files: 1, added: 2, removed: 1 },
  });
  const read = async (onlySince: boolean) =>
    String(
      await db.readChanges(
        ...([pool, ben.id, s.sessionId, third.id, onlySince] as const),
      ),
    );
  assert.deepEqual([await read(false), await read(true)], ["b2", "news"]);
  assert.equal(await code(), before);

  // Conflicts go back in the same way, and nobody can approve in the agent's place.
  await approve(third);
  await db.finishMerge(pool, "r1", (await db.claimMerge(pool, "r1"))!, {
    ...{ result: "conflict", files: ["x.ts"], output: "CONFLICT" },
  });
  const fourth = await claim();
  assert.equal(fourth.revises, third.id);
  const agent = { type: "agent", id: s.claude!.id } as const;
  await finish(fourth);
  await assert.rejects(approve(fourth, agent), /Only a person/);
  assert.equal(await db.claimMerge(pool, "r1"), null);
});

test("an approval can be taken back until the work has joined", async (t) => {
  const s = await setup(t);
  const { pool, work, approve, joined, outcomes, by } = s;
  const [a, b] = [await work("A"), await work("B")];
  await approve(a);
  await approve(b);
  const merge = (await db.claimMerge(pool, "r1"))!;
  await db.withdrawApproval(pool, by(), a.id);
  await db.withdrawApproval(pool, by(), a.id); // twice is once
  await assert.rejects(
    db.finishMerge(pool, "r1", merge, joined()),
    db.MergeEnded,
  );
  await db.stopAllRuns(pool, by()); // nothing goes on by itself after that
  assert.equal(await db.claimMerge(pool, "r1"), null);
  assert.deepEqual(await outcomes(), []);
  const back = (await s.events()).filter(
    (e) => e.type === "work.approval_withdrawn",
  );
  assert.equal(back.length, 2);

  await approve(b);
  await db.disconnectProject(pool, s.ana.id, s.projectId);
  assert.equal(await db.claimMerge(pool, "r1"), null);
  await db.requeueAbandonedMerges(pool);
  assert.deepEqual(await outcomes(), [[b.id, "problem"]]);
  await assert.rejects(approve(b), /no longer connected/);
});

test("work that ends with a question is not done before a person says so", async (t) => {
  const s = await setup(t);
  const { pool, work, claim, finish, approve, outcomes, by } = s;
  const asks = await work("A", { changes: null, asks: true });
  await pool.query("UPDATE project SET auto_review = true");
  await assert.rejects(db.reviseWork(pool, by(), asks.id, " "), /Say what/);
  await db.reviseWork(pool, by(s.ben), asks.id, "Use blue");
  const next = await claim();
  assert.deepEqual(
    [next.revises, next.feedback, next.owner],
    [asks.id, "Use blue", "user2"],
  );
  await finish(next, { asks: true });
  assert.equal(await db.claimRun(pool, "r1"), null); // nobody reviews half of the work
  await db.reviseWork(pool, by(), next.id, "Go on");
  const last = await claim();
  await finish(last, { changes: null, asks: true });
  await approve(last); // the person sees that nothing is missing
  assert.deepEqual(await outcomes(), [[last.id, "joined"]]);
});

const finding = (text: string) => ({
  ...{ id: randomUUID(), file: "app.ts", line: 3 as number | null, text },
});

test("an agent of the other vendor reviews finished work, and people decide about each finding", async (t) => {
  const s = await setup(t);
  const { pool, ana, ben, claude, codex, work, claim, finish, by } = s;
  await pool.query("UPDATE project SET auto_review = true");
  await db.saveKey(pool, testVault, ana.id, s.workspaceId, "openai", "key");
  const job = await work("Add it");
  const review = await claim();
  assert.deepEqual(
    [review.agent.id, review.reviews, review.isPlan, review.owner],
    [codex!.id, job.id, false, "user1"],
  );
  assert.equal(
    (await s.events()).findLast((e) => e.type === "run.requested")!.payload
      .taskId,
    undefined,
  );
  const [one, two, three] = [finding("1"), finding("2"), finding("3")];
  // Whatever its runner says, a review changes no code.
  await finish(review, { findings: [one, two, three] });
  await assert.rejects(
    db.readChanges(pool, ana.id, s.sessionId, review.id),
    db.RunNotFound,
  );
  await assert.rejects(s.approve(review), db.RunNotFound);
  assert.equal(await db.claimRun(pool, "r1"), null); // nobody reviews the review

  await db.dismissFinding(pool, by(ben), two.id);
  await db.dismissFinding(pool, by(), two.id);
  await assert.rejects(
    db.reviseWork(pool, by(), job.id, "", [one.id, two.id]),
    /already dealt with/,
  );
  await db.reviseWork(pool, by(), job.id, "Please", [one.id]);
  await assert.rejects(db.dismissFinding(pool, by(), one.id), /already sent/);
  const fix = await claim();
  assert.equal(fix.agent.id, claude!.id);
  assert.match(fix.feedback!, /^Please\n\n.*\n- app\.ts:3: 1$/);
  await finish(fix);

  // The fix is reviewed as well. A review without findings approves nothing.
  const again = await claim();
  assert.equal(again.reviews, fix.id);
  await finish(again, { changes: null, findings: [] });
  assert.equal(await db.claimMerge(pool, "r1"), null);
  await s.approve(fix);
  assert.ok(await db.claimMerge(pool, "r1"));
  const eve = await addMember(pool, "Other", 3);
  await assert.rejects(
    db.dismissFinding(pool, by(eve.actor), three.id),
    db.SessionNotFound,
  );
});

test("with one key the same agent reviews, and people can turn reviews off or ask for one", async (t) => {
  const s = await setup(t);
  const { pool, claude, work, claim, finish, by } = s;
  const job = await work("A");
  assert.equal(await db.claimRun(pool, "r1"), null);
  await db.requestReview(pool, by(), job.id);
  await assert.rejects(db.requestReview(pool, by(), job.id), db.RunActive);
  const review = await claim();
  assert.deepEqual([review.agent.id, review.reviews], [claude!.id, job.id]);
  await finish(review, { status: "failed", problem: "x", changes: null });
  await db.retryRun(pool, by(), review.id);
  assert.equal((await claim()).reviews, job.id);

  // A person who stops everything does not get a review of what was faster.
  await pool.query("UPDATE project SET auto_review = true");
  await db.startRun(pool, by(), s.projectId, "B");
  const late = await claim();
  await db.stopAllRuns(pool, by());
  await finish(late);
  assert.equal(await db.claimRun(pool, "r1"), null);
});
