import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import {
  openProvider,
  TESTED_MODELS,
  type Actor,
  type AgentSettings,
} from "@buildmoot/shared";
import * as db from "./index.ts";
import {
  addMember,
  addProject,
  createTestDatabase,
  testVault,
} from "./testing.ts";

const careful: AgentSettings = {
  ...{ name: "Careful", provider: "anthropic", model: "claude-opus-5-6" },
  ...{ instructions: "Write tests first.", limit: 9_000_000 },
  ...{ isReadOnly: false, isPaused: false },
};

async function setup(t: TestContext) {
  const { pool, drop } = await createTestDatabase();
  t.after(drop);
  await db.migrate(pool);
  const ana = await addMember(pool, "Team", 1);
  const ben = await addMember(pool, "Team", 2);
  const eve = await addMember(pool, "Eve's", 3);
  const { workspaceId } = ana;
  const owner = ana.actor.id;
  const projectId = await addProject(pool, owner, workspaceId);
  const sessionId = randomUUID();
  const by = (actor: Actor = ana.actor) => ({
    ...{ sessionId, key: randomUUID(), actor },
  });
  await db.createSession(pool, by(), workspaceId, "Goal");
  await pool.query("INSERT INTO runner (id) VALUES ('r1')");
  const start = async (agentId: string | null) =>
    (await db.startRun(pool, by(), projectId, "Do it", agentId)).runId;
  const claim = () => db.claimRun(pool, "r1");
  const patch = Buffer.from("patch");
  const finish = (job: db.RunJob) =>
    db.finishRun(pool, "r1", job, 1, {
      ...{ status: "done", problem: null, cost: 0, sandboxSeconds: 0 },
      changes: { files: 1, added: 1, removed: 0, patch },
    });
  const list = () => db.listAgents(pool, owner, workspaceId);
  const details = () => db.readSession(pool, owner, sessionId);
  return {
    ...{ pool, owner, ben: ben.actor.id, eve: eve.actor.id, workspaceId },
    ...{ projectId, sessionId, by, start, claim, finish, list, details },
  };
}

test("an admin adds a second Claude, and a change counts only for runs asked for later", async (t) => {
  const s = await setup(t);
  const { pool, owner, workspaceId } = s;
  const id = await db.createAgent(pool, owner, workspaceId, careful);
  assert.deepEqual((await s.list()).at(-1), { id, ...careful });

  await s.start(id);
  const next = {
    ...careful,
    ...{ name: "Cheap", model: null, limit: null, instructions: "Be quick." },
  };
  await db.changeAgent(pool, owner, id, next);
  await s.start(id);
  const jobs = [(await s.claim())!, (await s.claim())!];
  assert.deepEqual(
    jobs.map(({ agent, limit }) => [
      ...[agent.id, agent.name, agent.kind, agent.model, agent.instructions],
      limit,
    ]),
    [
      [
        ...[id, "Careful", "claude", "claude-opus-5-6", "Write tests first."],
        9_000_000,
      ],
      [id, "Cheap", "claude", null, "Be quick.", 5_000_000],
    ],
  );
});

test("only admins decide about agents, and only what works can be saved", async (t) => {
  const s = await setup(t);
  const { pool, owner, workspaceId } = s;
  const id = await db.createAgent(pool, owner, workspaceId, careful);
  for (const other of [s.ben, s.eve])
    for (const attempt of [
      () => db.createAgent(pool, other, workspaceId, careful),
      () => db.changeAgent(pool, other, id, careful),
      () => db.removeAgent(pool, other, id),
    ])
      await assert.rejects(
        attempt,
        other === s.ben ? db.NotAllowed : db.ProjectNotFound,
      );
  assert.equal((await db.listAgents(pool, s.ben, workspaceId)).length, 3);
  assert.deepEqual(await db.listAgents(pool, s.eve, workspaceId), []);

  for (const [changes, problem] of [
    [{ name: "cLaUde" }, /another agent is called cLaUde/i],
    [{ name: "X", model: "gpt-6-luna" }, /does not know this model/],
    [{ name: "X", provider: "other", model: null }, /does not know this model/],
    [{ name: "X", provider: openProvider(randomUUID()) }, /not in the work/],
  ] as const)
    await assert.rejects(
      db.createAgent(pool, owner, workspaceId, { ...careful, ...changes }),
      (e) => e instanceof db.SettingsProblem && problem.test(e.message),
    );
  await assert.rejects(
    db.changeAgent(pool, owner, id, { ...careful, name: "Codex" }),
    db.SettingsProblem,
  );
});

test("a paused agent takes no new work, and what waits goes on when it is resumed", async (t) => {
  const s = await setup(t);
  const { pool, owner } = s;
  const [claude, codex] = await s.list();
  const { id, ...settings } = claude!;
  await db.saveKey(
    ...([pool, testVault, owner, s.workspaceId, "openai", "k"] as const),
  );
  const waiting = await s.start(id);
  const pause = (isPaused: boolean) =>
    db.changeAgent(pool, owner, id, { ...settings, isPaused });
  await pause(true);
  assert.equal((await s.details()).agents[0]!.isPaused, true);
  assert.equal(await s.claim(), null);
  await assert.rejects(
    s.start(id),
    (e) => e instanceof db.AgentUnavailable && /is paused/.test(e.message),
  );
  // Without a choice, one that works gets it.
  await s.start(null);
  assert.equal((await s.claim())!.agent.id, codex!.id);
  await pause(false);
  assert.equal((await s.claim())!.id, waiting);
});

test("a removed agent is gone, but not what it did", async (t) => {
  const s = await setup(t);
  const { pool, owner, workspaceId } = s;
  const id = await db.createAgent(pool, owner, workspaceId, careful);
  await s.start(id);
  const job = (await s.claim())!;
  await assert.rejects(
    db.removeAgent(pool, owner, id),
    (e) => e instanceof db.SettingsProblem && /under way/.test(e.message),
  );
  await s.finish(job);
  await db.removeAgent(pool, owner, id);
  assert.ok(!(await s.list()).some((a) => a.id === id));
  const { agents, formerAgents } = await s.details();
  assert.equal(agents.length, 2);
  assert.deepEqual(formerAgents, { [id]: "Careful" });
  await assert.rejects(s.start(id), /Careful was removed/);
  await assert.rejects(
    db.reviseWork(pool, s.by(), job.id, "Better", []),
    db.AgentUnavailable,
  );
  // Its task stays, and can be given to another agent.
  const { rows } = await pool.query(
    `SELECT id, version, title, description, checks, responsible_id AS responsible, agent_id AS "agentId", files FROM task`,
  );
  const { id: taskId, version, ...task } = rows[0];
  const change = (n: number, changes: object) =>
    db.changeTask(pool, s.by(), taskId, n, {
      ...{ ...task, waitsFor: [], ...changes },
    });
  await change(version, { title: "New" });
  const [claude] = await s.list();
  await change(version + 1, { agentId: claude!.id });
  await assert.rejects(change(version + 2, { agentId: id }), db.TaskProblem);
  // The name is free again.
  await db.createAgent(pool, owner, workspaceId, careful);
});

test("an agent that only reads reviews first, saves nothing, and replaces no one's work", async (t) => {
  const s = await setup(t);
  const { pool, owner, workspaceId } = s;
  const reader = await db.createAgent(pool, owner, workspaceId, {
    ...{ ...careful, name: "Reader", isReadOnly: true },
  });
  await s.start(reader);
  const answer = (await s.claim())!;
  assert.equal(answer.agent.isReadOnly, true);
  await s.finish(answer);
  const saved = "SELECT FROM run_changes WHERE run_id = $1";
  assert.equal((await pool.query(saved, [answer.id])).rowCount, 0);

  await pool.query("UPDATE project SET auto_review = true");
  await s.start(null);
  const work = (await s.claim())!;
  await s.finish(work);
  await pool.query("UPDATE run SET commit_sha = 'abc'"); // as if it had begun on some code
  const review = (await s.claim())!;
  assert.deepEqual([review.agent.id, review.reviews], [reader, work.id]);
  await pool.query("UPDATE task SET agent_id = $1", [reader]);
  await assert.rejects(
    db.reviseWork(pool, s.by(), work.id, "Better", []),
    (e) => e instanceof db.AgentUnavailable && /only reads/.test(e.message),
  );
  const { runId } = await db.startPlan(
    ...([pool, s.by(), s.projectId, reader, "More"] as const),
  );
  await pool.query("UPDATE run SET status = 'failed' WHERE id = $1", [
    review.id,
  ]);
  const planner = (await s.claim())!;
  assert.equal(planner.id, runId);
  const names = (await db.readPlanning(pool, planner)).agents.map(
    (a) => a.name,
  );
  assert.deepEqual(names, ["Claude"]); // Codex has no key
});

test("every agent gets the repository's instructions as they are when it starts", async (t) => {
  const s = await setup(t);
  const change = (person: string, instructions: string) =>
    db.changeProject(s.pool, person, s.projectId, {
      ...{ setupCommand: "", checkCommand: "", autoReview: false },
      instructions,
    });
  await s.start(null);
  await change(s.owner, " Use tabs. ");
  await assert.rejects(change(s.ben, "No"), db.NotAllowed);
  assert.equal((await s.claim())!.repositoryInstructions, "Use tabs.");
});

test("an open-weight model belongs to its workspace, with a key that goes nowhere else", async (t) => {
  const s = await setup(t);
  const { pool, owner, workspaceId } = s;
  const glm = TESTED_MODELS[0]!;
  const create = (person: string) =>
    db.createModel(pool, testVault, person, workspaceId, glm, "glm-key");
  await assert.rejects(create(s.ben), db.NotAllowed);
  await assert.rejects(create(s.eve), db.ProjectNotFound);
  const modelId = await create(owner);
  assert.deepEqual(await db.listModels(pool, s.ben, workspaceId), [
    { id: modelId, ...glm },
  ]);
  assert.deepEqual(await db.listModels(pool, s.eve, workspaceId), []);
  const provider = openProvider(modelId);
  const settings = { ...careful, provider, model: null, name: "GLM" };
  const id = await db.createAgent(pool, owner, workspaceId, settings);

  // Its price is the one from when the run starts.
  await s.start(id);
  const change = (changes: object, key: string | null = null, who = owner) =>
    db.changeModel(
      ...([
        pool,
        testVault,
        who,
        modelId,
        { ...glm, ...changes },
        key,
      ] as const),
    );
  await assert.rejects(change({}, null, s.ben), db.NotAllowed);
  await change({ prices: { input: 1, cached: 2, output: 3 } });
  const job = (await s.claim())!;
  assert.equal(job.agent.kind, "opencode");
  assert.deepEqual(job.agent.endpoint, {
    ...{ id: modelId, ...glm, prices: { input: 1, cached: 2, output: 3 } },
  });
  assert.equal(await db.openKey(pool, testVault, job.id), "glm-key");

  // An admin cannot read a key that another one entered by sending it to an address of their own.
  for (const changes of [
    { url: "https://evil.example/v1" },
    { model: "other" },
    { host: "other" },
  ]) {
    await assert.rejects(change(changes), db.SettingsProblem);
    await change(changes, "new-key");
    await change({}, "glm-key");
  }

  await assert.rejects(
    db.removeModel(pool, owner, modelId),
    (e) => e instanceof db.SettingsProblem && /^GLM uses/.test(e.message),
  );
  await s.finish(job);
  await db.removeAgent(pool, owner, id);
  await assert.rejects(db.removeModel(pool, s.ben, modelId), db.NotAllowed);
  await db.removeModel(pool, owner, modelId);
  const { keys } = await db.readSpending(pool, owner, workspaceId);
  assert.deepEqual(
    keys.map((k) => k.provider),
    ["anthropic"],
  );
  await assert.rejects(
    db.createAgent(pool, owner, workspaceId, settings),
    db.SettingsProblem,
  );
});
