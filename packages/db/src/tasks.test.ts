import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { Actor, Plan, TaskFields } from "@buildmoot/shared";
import * as db from "./index.ts";
import {
  addMember,
  addProject,
  createTestDatabase,
  joinWork,
} from "./testing.ts";

async function setup(t: TestContext) {
  const { pool, drop } = await createTestDatabase();
  t.after(drop);
  await db.migrate(pool);
  const ana = await addMember(pool, "Team", 1);
  const ben = await addMember(pool, "Team", 2);
  const { workspaceId } = ana;
  const projectId = await addProject(pool, ana.actor.id, workspaceId);
  const [claude, codex] = await db.listAgents(pool, ana.actor.id, workspaceId);
  const sessionId = randomUUID();
  const by = (actor: Actor) => ({ sessionId, key: randomUUID(), actor });
  await db.createSession(pool, by(ana.actor), workspaceId, "Goal");
  await pool.query("INSERT INTO runner (id) VALUES ('r1')");
  const fields = (changes: Partial<TaskFields> = {}): TaskFields => ({
    ...{ title: "Task", description: "", checks: [], files: [] },
    ...{ responsible: null, agentId: null, waitsFor: [], ...changes },
  });
  const add = async (changes: Partial<TaskFields> = {}) =>
    (await db.createTask(pool, by(ana.actor), fields(changes))).taskId;
  const titles = async () =>
    (
      await pool.query(
        "SELECT title FROM task WHERE session_id = $1 ORDER BY position",
        [sessionId],
      )
    ).rows.map((r) => r.title);
  /** Someone approves everything that still needs it, as it is now. */
  const approve = async (actor: Actor = ana.actor) => {
    const { rows } = await pool.query(
      `SELECT id AS "taskId", version FROM task WHERE approved_version IS DISTINCT FROM version AND coalesce(
         (SELECT status FROM run WHERE task_id = task.id ORDER BY request_seq DESC LIMIT 1), 'failed') IN ('failed', 'stopped')`,
    );
    await db.approvePlan(pool, by(actor), rows);
  };
  const events = () => db.readEvents(pool, ana.actor.id, sessionId);
  /** Has a runner finish the run that waits. */
  const finish = async (status: "done" | "failed") => {
    const job = (await db.claimRun(pool, "r1"))!;
    await db.finishRun(pool, "r1", job, 1, {
      ...{ status, problem: null, cost: 0, sandboxSeconds: 0, changes: null },
    });
    return job;
  };
  return {
    ...{ pool, ana: ana.actor, ben: ben.actor, workspaceId, projectId },
    ...{ claude: claude!, codex: codex!, sessionId, by, fields, add },
    ...{ titles, events, finish, approve },
  };
}
const problem = (message: RegExp) => (error: unknown) => {
  assert.ok(error instanceof db.TaskProblem, String(error));
  assert.match(error.message, message);
  return true;
};

test("when two people edit a task at once, one is told and nothing is lost", async (t) => {
  const { pool, ana, ben, by, fields, add, events } = await setup(t);
  const id = await add();
  const results = await Promise.allSettled([
    db.changeTask(pool, by(ana), id, 1, fields({ title: "Ana's" })),
    db.changeTask(pool, by(ben), id, 1, fields({ title: "Ben's" })),
  ]);
  const refused = results.filter((r) => r.status === "rejected");
  assert.equal(refused.length, 1);
  problem(/^user[12] changed this task in the meantime/)(refused[0]!.reason);
  const changes = (await events()).filter((e) => e.type === "task.changed");
  assert.equal(changes.length, 1);
  const { rows } = await pool.query("SELECT title, version FROM task");
  assert.deepEqual(rows, [{ title: changes[0]!.payload.title, version: 2 }]);

  // Someone who has seen it can go on, and saving without a change says nothing to anyone.
  const next = fields({ title: "Both", checks: [" one ", "", "two"] });
  const saved = await db.changeTask(pool, by(ben), id, 2, next);
  assert.equal(saved.version, 3);
  assert.equal((await db.changeTask(pool, by(ana), id, 3, next)).version, 3);
  const last = (await events()).at(-1)!;
  assert.ok(last.type === "task.changed" && last.payload.version === 3);
  assert.deepEqual(last.payload.checks, ["one", "two"]);
  await assert.rejects(db.removeTask(pool, by(ana), id, 2), problem(/user2/));
});

test("a repeated save has no second effect", async (t) => {
  const { pool, ana, by, fields, add, events } = await setup(t);
  const id = await add();
  const request = by(ana);
  const save = () =>
    db.changeTask(pool, request, id, 1, fields({ title: "New" }));
  assert.deepEqual(await Promise.all([save(), save()]), [
    ...[{ version: 2 }, { version: 2 }],
  ]);
  assert.equal((await events()).length, 3);
});

test("people sort tasks without undoing each other's order", async (t) => {
  const { pool, ana, ben, by, add, titles } = await setup(t);
  const [a, b, c] = [
    await add({ title: "a" }),
    await add({ title: "b" }),
    await add({ title: "c" }),
  ];
  const move = (
    actor: Actor,
    id: string,
    before: string | null,
    next: string | null,
  ) => db.moveTask(pool, by(actor), id, before, next);
  await move(ana, c, a, null);
  assert.deepEqual(await titles(), ["c", "a", "b"]);
  // Ben still sees a, b, c and wants c in the middle.
  await assert.rejects(
    move(ben, a, null, b).then(() => move(ben, c, b, null)),
    problem(/order/),
  );
  assert.deepEqual(await titles(), ["c", "b", "a"]);
  await move(ben, b, null, a);
  assert.deepEqual(await titles(), ["c", "a", "b"]);
  await assert.rejects(move(ana, a, randomUUID(), b), db.TaskNotFound);
});

test("tasks cannot wait for each other in a circle, even when two people save at once", async (t) => {
  const { pool, ana, ben, by, fields, add } = await setup(t);
  const a = await add({ title: "A" });
  const b = await add({ title: "B", waitsFor: [a] });
  const c = await add({ title: "C", waitsFor: [b, b] });
  const wait = (actor: Actor, id: string, title: string, waitsFor: string[]) =>
    db.changeTask(pool, by(actor), id, 1, fields({ title, waitsFor }));
  await assert.rejects(
    wait(ana, a, "A", [c]),
    problem(/“A” → “C” → “B” → “A”/),
  );
  await assert.rejects(wait(ana, a, "A", [a]), problem(/itself/));
  await assert.rejects(wait(ana, a, "A", [randomUUID()]), problem(/removed/));

  const [x, y] = [await add({ title: "X" }), await add({ title: "Y" })];
  const results = await Promise.allSettled([
    wait(ana, x, "X", [y]),
    wait(ben, y, "Y", [x]),
  ]);
  assert.deepEqual(results.map((r) => r.status).toSorted(), [
    ...["fulfilled", "rejected"],
  ]);
  await assert.rejects(
    db.removeTask(pool, by(ana), a, 1),
    problem(/“B” waits/),
  );
  await db.removeTask(pool, by(ana), c, 1);
});

test("a task takes only people, agents and tasks of its own workspace and session", async (t) => {
  const { pool, ana, ben, workspaceId, by, fields, add } = await setup(t);
  const eve = await addMember(pool, "Other", 3);
  const [theirs] = await db.listAgents(pool, eve.actor.id, eve.workspaceId);
  const id = await add({ title: "A", responsible: ben.id });
  await assert.rejects(add({ responsible: eve.actor.id }), problem(/person/));
  await assert.rejects(add({ agentId: theirs!.id }), problem(/agent/));
  const other = { sessionId: randomUUID(), key: "1", actor: ana };
  await db.createSession(pool, other, workspaceId, "Other goal");
  const second = { ...other, key: "2" };
  await assert.rejects(
    db.createTask(pool, second, fields({ waitsFor: [id] })),
    problem(/removed/),
  );
  await assert.rejects(
    db.changeTask(pool, second, id, 1, fields()),
    db.TaskNotFound,
  );
  for (const act of [
    () => db.createTask(pool, by(eve.actor), fields()),
    () => db.changeTask(pool, by(eve.actor), id, 1, fields()),
    () => db.moveTask(pool, by(eve.actor), id, null, null),
    () => db.removeTask(pool, by(eve.actor), id, 1),
    () => db.startTask(pool, by(eve.actor), id, 1, randomUUID()),
  ])
    await assert.rejects(act(), db.SessionNotFound);

  // Someone who leaves stays on the task, which can still be edited.
  await pool.query("DELETE FROM member WHERE person_id = $1", [ben.id]);
  const kept = fields({ title: "New", responsible: ben.id });
  await db.changeTask(pool, by(ana), id, 1, kept);
  await assert.rejects(add({ responsible: ben.id }), problem(/person/));
  const details = await db.readSession(pool, ana.id, by(ana).sessionId);
  assert.equal(details.people[ben.id], "user2");
  assert.deepEqual(details.members, [ana.id]);
});

test("a task starts when it has an agent and what it waits for is done", async (t) => {
  const s = await setup(t);
  const { pool, ana, by, projectId, claude, codex, add, finish, approve } = s;
  const first = await add({ title: "First", agentId: claude.id });
  const second = await add({
    ...{ title: "Second", description: "All of it.", agentId: claude.id },
    ...{ checks: ["It works"], files: ["src/a.ts"], waitsFor: [first] },
  });
  const start = (id: string, version = 1) =>
    db.startTask(pool, by(ana), id, version, projectId);
  await assert.rejects(start(first), problem(/Nobody has approved/));
  const nobodys = await add();
  await approve();
  await assert.rejects(start(nobodys), problem(/Choose an agent/));
  await assert.rejects(start(first, 2), problem(/changed/));
  await start(first);
  await assert.rejects(start(first), db.RunActive);
  await finish("failed");
  assert.deepEqual(await start(second), { runId: null }); // later, by itself
  await start(first); // trying again is fine
  await finish("done");
  await assert.rejects(start(first), problem(/already done/));
  await assert.rejects(
    db.removeTask(pool, by(ana), first, 1),
    problem(/stays/),
  );

  await assert.rejects(start(second), db.RunActive); // it has begun
  const job = await finish("failed");
  assert.equal(
    job.task,
    "Second\n\nAll of it.\n\nDone when:\n- It works\n\nFiles that this is expected to touch:\n- src/a.ts\nChange others only if the task needs it.",
  );
  await db.retryRun(pool, by(ana), job.id);
  const { rows } = await pool.query(
    "SELECT count(*)::int AS runs FROM run WHERE task_id = $1",
    [second],
  );
  assert.deepEqual(rows, [{ runs: 2 }]);
  // Codex has no key here.
  const other = await add({ title: "Third", agentId: codex.id });
  await approve();
  await finish("done");
  await assert.rejects(start(other), db.KeyMissing);
});

test("a request without a plan makes its own task", async (t) => {
  const { pool, ana, by, projectId, claude, events } = await setup(t);
  await db.startRun(pool, by(ana), projectId, "@Claude, fix the login");
  const [, created, requested] = await events();
  assert.ok(created?.type === "task.created");
  assert.ok(requested?.type === "run.requested");
  assert.equal(requested.payload.taskId, created.payload.taskId);
  assert.equal(requested.payload.task, "@Claude, fix the login");
  const { taskId: _, ...rest } = created.payload;
  assert.deepEqual(rest, {
    ...{ title: "fix the login", description: "", checks: [], files: [] },
    ...{ responsible: ana.id, agentId: claude.id, waitsFor: [] },
  });
});

test("an approval counts only for the version that the person saw", async (t) => {
  const s = await setup(t);
  const { pool, ana, ben, by, fields, add, events, approve } = s;
  const agentId = s.claude.id;
  const a = await add({ title: "A", agentId });
  const b = await add({ title: "B", agentId });
  const seen = [
    { taskId: b, version: 1 },
    { taskId: a, version: 1 },
  ];
  // Ben changes one while Ana reads.
  await db.changeTask(pool, by(ben), b, 1, fields({ title: "B2", agentId }));
  await assert.rejects(
    db.approvePlan(pool, by(ana), seen),
    problem(/plan changed/),
  );
  await assert.rejects(
    db.approvePlan(pool, by(ana), [seen[1]!]), // one that is not mentioned
    problem(/plan changed/),
  );
  const start = (id: string, version: number) =>
    db.startTask(pool, by(ben), id, version, s.projectId);
  await assert.rejects(start(a, 1), problem(/Nobody has approved/));
  await approve();
  const last = (await events()).at(-1)!;
  assert.ok(last.type === "plan.approved");
  assert.equal(last.payload.tasks.length, 2);

  // An edit needs a new approval, and only for that task.
  await db.changeTask(pool, by(ben), b, 2, fields({ title: "B3", agentId }));
  await assert.rejects(start(b, 3), problem(/Nobody has approved/));
  await start(a, 1);
  await db.approvePlan(pool, by(ana), [{ taskId: b, version: 3 }]);
  // When two approve at once, the second has nothing left to do.
  await db.approvePlan(pool, by(ben), [{ taskId: b, version: 3 }]);
  const approvals = (await events()).filter((e) => e.type === "plan.approved");
  assert.equal(approvals.length, 2);
  const eve = await addMember(pool, "Other", 3);
  await assert.rejects(
    db.approvePlan(pool, by(eve.actor), seen),
    db.SessionNotFound,
  );
});

test("a drafted plan joins the list, and nothing that people did is lost", async (t) => {
  const s = await setup(t);
  const { pool, ana, ben, by, fields, projectId, claude, titles, events } = s;
  const task = (id: string, title: string, waitsFor: string[] = []) => ({
    ...{ ...fields({ title, waitsFor, responsible: ana.id }), id },
    agentId: claude.id,
  });
  const [a, b, c, d] = Array.from({ length: 4 }, () => randomUUID());
  const draft = async (plan: Plan, meanwhile = async () => {}) => {
    const { runId } = await db.startPlan(
      pool,
      by(ana),
      projectId,
      claude.id,
      " ",
    );
    const job = (await db.claimRun(pool, "r1"))!;
    assert.ok(job.isPlan && job.id === runId);
    const planning = await db.readPlanning(pool, job);
    await meanwhile();
    await db.finishRun(pool, "r1", job, 1, {
      ...{ status: "done", problem: null, cost: 0, sandboxSeconds: 0, plan },
      changes: { files: 1, added: 1, removed: 0, patch: Buffer.from("x") },
    });
    return planning;
  };
  const planning = await draft({
    tasks: [task(a!, "A", [b!]), task(b!, "B"), task(c!, "C")],
    replaces: [],
  });
  assert.equal(planning.goal, "Goal");
  assert.equal(planning.responsible, ana.id);
  assert.deepEqual(planning.agents, [{ id: claude.id, name: "Claude" }]); // no key for Codex
  assert.deepEqual(await titles(), ["A", "B", "C"]);
  // The code of such a run is never kept, whatever the runner says.
  assert.equal((await pool.query("SELECT FROM run_changes")).rowCount, 0);
  const last = (await events()).at(-1)!;
  assert.ok(last.type === "run.finished" && last.payload.tasks === 3);

  // The next draft replaces two of them. Ben changes one in the meantime, which waits for the other.
  const again = await draft(
    { tasks: [task(d!, "D", [c!, a!])], replaces: [a!, b!, c!] },
    async () => {
      const news = fields({ title: "Ben's", waitsFor: [b!] });
      await db.changeTask(pool, by(ben), a!, 1, news);
    },
  );
  assert.deepEqual(
    again.tasks.map((x) => x.isDraft),
    [true, true, true],
  );
  assert.deepEqual(await titles(), ["Ben's", "B", "D"]);
  const { rows } = await pool.query(
    "SELECT waits_for FROM task WHERE id = $1",
    [d],
  );
  assert.deepEqual(rows[0].waits_for, [a]);
  await assert.rejects(
    db.startTask(pool, by(ana), d!, 1, projectId),
    problem(/Nobody has approved/),
  );
});

test("a plan does not hide finished work, and can be tried again", async (t) => {
  const s = await setup(t);
  const { pool, ana, by, projectId, claude, finish } = s;
  const ask = () => db.startPlan(pool, by(ana), projectId, claude.id, "Look");
  await ask();
  const { id } = await finish("failed");
  await db.retryRun(pool, by(ana), id);
  const again = await finish("done");
  assert.ok(again.isPlan && again.task === "Look");
  assert.deepEqual(await s.titles(), []); // it only asked something

  // Work that was finished before a plan can still be published and built on.
  const start = () => db.startRun(pool, by(ana), projectId, "Do it");
  const { runId } = await start();
  const job = (await db.claimRun(pool, "r1"))!;
  const payload = { commit: "a".repeat(40) };
  await db.recordProgress(pool, "r1", job, 1, { type: "run.started", payload });
  await db.finishRun(pool, "r1", job, 2, {
    ...{ status: "done", problem: null, cost: 0, sandboxSeconds: 0 },
    changes: { files: 1, added: 1, removed: 0, patch: Buffer.from("x") },
  });
  await joinWork(pool, by(ana), runId, "x");
  await ask();
  await finish("done");
  await db.requestPullRequest(pool, by(ana), runId, "Title", "http://x");
  await start();
  assert.equal((await db.claimRun(pool, "r1"))!.continues, runId);
});
