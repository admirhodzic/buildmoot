import {
  hasRole,
  onlyFor,
  taskFrom,
  type ChangeCount,
  type Actor,
  type EventPayloads,
  type FileRef,
  type ModelSettings,
  type CodeState,
  type Finding,
  type Plan,
  type RunCost,
  type RunResult,
} from "@buildmoot/shared";
import {
  clean,
  runCommand,
  type CommandContext,
  type Request,
} from "./events.ts";
import { checkFiles, saveMade, type MadeFile } from "./files.ts";
import { transaction, type Pool, type Transaction } from "./index.ts";
import { ProjectNotFound, type CheckoutJob } from "./projects.ts";
import { findWork, withdrawApprovals } from "./merges.ts";
import { OPEN_MODEL } from "./models.ts";
import { mayWork, roleIn } from "./roles.ts";
import { addReview, saveFindings } from "./reviews.ts";
import {
  addPlan,
  addTask,
  cancelStarts,
  startWaiting,
  TaskProblem,
} from "./tasks.ts";

/** There is no such run in this session, or it cannot be retried. */
export class RunNotFound extends Error {}
/** An agent is already waiting or working on this task, or on a plan for this session. */
export class RunActive extends Error {}
/** The run has ended or is about to, so its agent would not get a message any more. */
export class RunClosed extends Error {
  agent: string;
  constructor(agent: string) {
    super();
    this.agent = agent;
  }
}
/** Someone else owns this run and has locked it, in words for people. */
export class RunLocked extends Error {}
/** The workspace has no key for the agent's model yet. */
export class KeyMissing extends Error {
  provider: string;
  constructor(provider: string) {
    super();
    this.provider = provider;
  }
}
/** The agent takes no work, or not this, in words for people. */
export class AgentUnavailable extends Error {}
/** Whether a run could not be added because something is missing for it. Nothing was written then. */
export const isMissing = (error: unknown): boolean =>
  error instanceof KeyMissing ||
  error instanceof ProjectNotFound ||
  error instanceof AgentUnavailable;
/** The run is over, or it belongs to another runner. Whoever gets this must stop working on it. */
export class RunEnded extends Error {}

const SYSTEM: Actor = { type: "system", id: "buildmoot" };

interface NewRun {
  projectId: string | null;
  /** People want none. Otherwise a missing project means that it was disconnected. */
  withoutRepository: boolean;
  task: string;
  /** Null for the workspace's first agent. */
  agentId: string | null;
  retryOf: string | null;
  /** The task it belongs to. Null makes a new one from what was asked, unless the agent only plans. */
  taskId: string | null;
  isPlan?: boolean;
  /** The finished work that it only looks at. */
  reviews?: string | null;
  /** What people want to be different about the earlier work on this task. A retry has the same. */
  feedback?: string;
  findings?: string[];
  because?: "conflict" | "checks";
  /** What came with the request. */
  files?: FileRef[] | null;
  /** The event that led to it. */
  causedBy?: number;
}

export async function addRun(
  context: CommandContext,
  { sessionId, actor }: Omit<Request, "key">,
  { projectId, task, agentId, retryOf, ...rest }: NewRun,
): Promise<{ runId: string }> {
  const { client, append } = context;
  const { isPlan = false, reviews = null, findings, because } = rest;
  const { withoutRepository, files } = rest;
  if (!projectId && !withoutRepository) throw new ProjectNotFound();
  const { rows: before } = await client.query<{
    active: boolean;
    approved: boolean;
    revises: string | null;
    feedback: string | null;
  }>(
    `SELECT EXISTS (SELECT FROM run WHERE session_id = $1 AND status IN ('queued', 'running')
         AND (task_id = $2 OR reviews = $4 OR $3 AND task_id IS NULL AND reviews IS NULL)) AS active,
       EXISTS (SELECT FROM merge m JOIN run r ON r.id = m.run_id
         WHERE r.task_id = $2 AND m.status IN ('queued', 'running')) AS approved,
       (SELECT CASE WHEN NOT combined AND (commit_sha IS NOT NULL OR without_repository) THEN id END FROM run
         WHERE task_id = $2 AND status = 'done' ORDER BY request_seq DESC LIMIT 1) AS revises,
       (SELECT feedback FROM run WHERE id = $5) AS feedback`,
    [sessionId, rest.taskId, isPlan, reviews, retryOf],
  );
  const { active, approved, revises } = before[0]!;
  if (active) throw new RunActive();
  if (approved)
    throw new TaskProblem(
      "This work is approved and about to join the session’s code. Take back the approval first.",
    );
  const feedback = rest.feedback ?? before[0]!.feedback;
  const { rows } = await client.query<{
    id: string;
    full_name: string | null;
    limit: number;
    agent_id: string;
    name: string;
    provider: string;
    has_key: boolean;
    paused: boolean;
    read_only: boolean;
    is_removed: boolean;
  }>(
    `SELECT gen_random_uuid() AS id, p.full_name, coalesce(a.limit_micros, w.run_limit_micros) AS limit,
       a.id AS agent_id, a.name, a.provider, a.paused, a.read_only, a.removed_at IS NOT NULL AS is_removed,
       EXISTS (SELECT FROM provider_key k WHERE k.workspace_id = w.id AND k.provider = a.provider) AS has_key
     FROM session s JOIN workspace w ON w.id = s.workspace_id JOIN agent a ON a.workspace_id = w.id
       LEFT JOIN project p ON p.id = $1 AND p.workspace_id = w.id
     WHERE ($1::uuid IS NULL OR p.id IS NOT NULL) AND s.id = $2 AND (a.id = $3 OR $3::uuid IS NULL AND a.removed_at IS NULL)
     ORDER BY a.paused, a.created_at, a.id LIMIT 1 FOR SHARE OF a`,
    [projectId, sessionId, agentId],
  );
  if (!rows[0]) throw new ProjectNotFound();
  const { name } = rows[0];
  if (rows[0].is_removed)
    throw new AgentUnavailable(
      `${name} was removed. Choose another agent for this task first.`,
    );
  if (rows[0].paused)
    throw new AgentUnavailable(
      `${name} is paused, so it takes no new work. An admin can resume it.`,
    );
  // Its run would become the newest on the task, without the work that is there already.
  if (rows[0].read_only && revises)
    throw new AgentUnavailable(
      `${name} only reads, so it cannot change this work. Choose another agent for this task first.`,
    );
  if (!rows[0].has_key) throw new KeyMissing(rows[0].provider);
  const { id: runId, full_name: repository, limit } = rows[0];
  const agent = { id: rows[0].agent_id, name };
  let { taskId, causedBy } = rest;
  if (!taskId && !isPlan && !reviews) {
    const nothing = { checks: [], waitsFor: [], files: [] };
    const fields = {
      ...taskFrom(clean(task), agent.name),
      ...{ responsible: actor.id, agentId: agent.id, ...nothing },
    };
    // Whoever asks for exactly this has approved it.
    const options = { isApproved: true };
    ({ taskId, seq: causedBy } = await addTask(
      ...([context, sessionId, actor, fields, options] as const),
    ));
  }
  const seq = await append(
    "run.requested",
    {
      ...{ runId, ...(taskId && { taskId }), ...(isPlan && { plan: true }) },
      ...{ ...(repository && { repository }), task, agent, retryOf, limit },
      ...(files?.length && { files }),
      ...{ ...(revises && { revises }), ...(feedback && { feedback }) },
      ...{ ...(findings?.length && { findings }), ...(because && { because }) },
      ...(reviews && { reviews }),
    },
    causedBy,
    actor,
  );
  await client.query(
    `INSERT INTO run (id, session_id, project_id, task, retry_of, request_seq, limit_micros,
       agent_id, agent_name, agent_kind, provider, model, instructions, read_only, task_id, revises, feedback, reviews, without_repository, owner_id)
     SELECT $1, $2, $3, $4, $5, $6, $7, id, name, kind, provider, model, instructions, read_only, $9, $10, $11, $12, $13, $14
     FROM agent WHERE id = $8`,
    [
      runId,
      sessionId,
      projectId,
      task.toWellFormed().replaceAll("\0", ""),
      retryOf,
      seq,
      limit,
      agent.id,
      taskId,
      ...[revises, feedback && clean(feedback), reviews, withoutRepository],
      actor.id,
    ],
  );
  return { runId };
}

/**
 * Asks an agent to do a task on a project of the session's workspace, or only on the session's files if
 * `projectId` is null. Without `agentId`, its first agent does it.
 */
export function startRun(
  pool: Pool,
  request: Request,
  projectId: string | null,
  task: string,
  agentId: string | null = null,
  files: FileRef[] = [],
): Promise<{ runId: string }> {
  const about = { ...(agentId && { agentId }), ...(files.length && { files }) };
  const input = { projectId, task, ...about };
  const command = { ...request, name: "startRun", input };
  const run = { projectId, task, agentId, retryOf: null, taskId: null, files };
  return runCommand(pool, command, async (context) => {
    await checkFiles(context.client, request.sessionId, files);
    const withoutRepository = projectId === null;
    return addRun(context, request, { ...run, withoutRepository });
  });
}

/** Asks an agent to draft tasks for the session's goal. `text` is what it should know besides that. */
export function startPlan(
  pool: Pool,
  request: Request,
  projectId: string | null,
  agentId: string,
  text: string,
): Promise<{ runId: string }> {
  const input = { projectId, agentId, text };
  const command = { ...request, name: "startPlan", input };
  const task = text.trim() || "Draft a plan for the goal of this session.";
  const withoutRepository = projectId === null;
  const about = { withoutRepository, retryOf: null, taskId: null };
  const run = { projectId, agentId, task, ...about };
  return runCommand(pool, command, (context) =>
    addRun(context, request, { ...run, isPlan: true }),
  );
}

/** Starts the newest run of a task again, with the same agent on a new copy of the code. */
export function retryRun(
  pool: Pool,
  request: Request,
  runId: string,
): Promise<{ runId: string }> {
  const command = { ...request, name: "retryRun", input: { runId } };
  return runCommand(pool, command, async (context) => {
    const { rows } = await context.client.query<Omit<NewRun, "retryOf">>(
      `SELECT project_id AS "projectId", task, agent_id AS "agentId", task_id AS "taskId", reviews,
         without_repository AS "withoutRepository",
         (SELECT payload->'files' FROM event e WHERE e.session_id = r.session_id AND e.seq = r.request_seq) AS files,
         task_id IS NULL AND reviews IS NULL AS "isPlan" FROM run r WHERE id = $1 AND session_id = $2 AND status IN ('stopped', 'failed') AND NOT EXISTS (
         SELECT FROM run n WHERE n.session_id = $2 AND n.task_id IS NOT DISTINCT FROM r.task_id AND n.reviews IS NOT DISTINCT FROM r.reviews
           AND n.request_seq > r.request_seq)`,
      [runId, request.sessionId],
    );
    if (!rows[0]) throw new RunNotFound();
    return addRun(context, request, { ...rows[0], retryOf: runId });
  });
}

interface OwnedRun {
  owner_id: string | null;
  locked: boolean;
}
const isLockedFor = ({ locked, owner_id }: OwnedRun, { id }: Actor) =>
  locked && owner_id !== id;

/** Finds a run that has not ended, for someone who wants to decide who can steer it. */
async function findOwned(
  { client, role }: CommandContext,
  { sessionId, actor }: Request,
  runId: string,
  isForAdmins: boolean,
): Promise<OwnedRun> {
  const { rows } = await client.query<
    OwnedRun & { status: string; agent_name: string; login: string | null }
  >(
    `SELECT owner_id, locked, status, agent_name, (SELECT login FROM person WHERE id = owner_id) AS login
     FROM run WHERE id = $1 AND session_id = $2 FOR UPDATE`,
    [runId, sessionId],
  );
  const run = rows[0];
  if (!run) throw new RunNotFound();
  if (!["queued", "running"].includes(run.status))
    throw new RunLocked("This run has ended.");
  const isAdmin = role !== null && hasRole(role, "admin");
  if (run.owner_id !== actor.id && !(isForAdmins && isAdmin))
    throw new RunLocked(
      `${run.login ?? "Someone else"} owns this run, so only ${run.login ?? "its owner"}${isForAdmins ? " and admins" : ""} can do this.`,
    );
  return run;
}

/**
 * While a run is locked, only its owner can write to its agent and stop it. Admins can unlock it too,
 * because the owner may be away.
 */
export function lockRun(
  pool: Pool,
  request: Request,
  runId: string,
  locked = true,
): Promise<object> {
  const name = locked ? "lockRun" : "unlockRun";
  const command = { ...request, name, input: { runId } };
  return runCommand(pool, command, async (context) => {
    const run = await findOwned(context, request, runId, !locked);
    if (run.locked === locked) return {};
    await context.client.query("UPDATE run SET locked = $2 WHERE id = $1", [
      runId,
      locked,
    ]);
    await context.append(locked ? "run.locked" : "run.unlocked", { runId });
    return {};
  });
}
export const unlockRun = (pool: Pool, request: Request, runId: string) =>
  lockRun(pool, request, runId, false);

/** Its owner or an admin gives a run to someone else. It stays locked if it was. */
export function handOverRun(
  pool: Pool,
  request: Request,
  runId: string,
  to: string,
): Promise<object> {
  const command = { ...request, name: "handOverRun", input: { runId, to } };
  return runCommand(pool, command, async (context) => {
    const { client, append } = context;
    const run = await findOwned(context, request, runId, true);
    if (run.owner_id === to) return {};
    const role = await roleIn(client, to, request.sessionId);
    if (!role)
      throw new RunLocked("This person is not in the workspace any more.");
    if (!hasRole(role, "editor"))
      throw new RunLocked(onlyFor("editor", "own a run"));
    await client.query("UPDATE run SET owner_id = $2 WHERE id = $1", [
      runId,
      to,
    ]);
    await append("run.handed_over", { runId, to });
    return {};
  });
}

/** Stops a run at once if no runner has it yet. Otherwise its runner stops it. */
export function stopRun(
  pool: Pool,
  request: Request,
  runId: string,
): Promise<object> {
  const command = { ...request, name: "stopRun", input: { runId } };
  return runCommand(pool, command, async (context) => {
    const { rows } = await context.client.query<StoppableRun>(
      `SELECT id, status, stop_requested, owner_id, locked FROM run WHERE id = $1 AND session_id = $2 FOR UPDATE`,
      [runId, request.sessionId],
    );
    if (!rows[0]) throw new RunNotFound();
    const isOver = !["queued", "running"].includes(rows[0].status);
    if (!isOver && isLockedFor(rows[0], request.actor))
      throw new RunLocked(LOCKED);
    await stop(context, rows[0]);
    return {}; // stopping a run that has ended is not a mistake
  });
}

/** Stops every run of a session, except those that others have locked. Nothing starts or joins by itself any more, so approvals are taken back. */
export function stopAllRuns(pool: Pool, request: Request): Promise<object> {
  const command = { ...request, name: "stopAllRuns", input: {} };
  return runCommand(pool, command, async (context) => {
    await cancelStarts(context, request.sessionId);
    await withdrawApprovals(context, request.sessionId);
    const { rows } = await context.client.query<StoppableRun>(
      `SELECT id, status, stop_requested, owner_id, locked FROM run
       WHERE session_id = $1 AND status IN ('queued', 'running') ORDER BY request_seq FOR UPDATE`,
      [request.sessionId],
    );
    for (const run of rows)
      if (!isLockedFor(run, request.actor)) await stop(context, run);
    return {};
  });
}

const LOCKED =
  "The owner of this run has locked it, so nobody else can write to the agent or stop it.";

interface StoppableRun extends OwnedRun {
  id: string;
  status: string;
  stop_requested: boolean;
}
async function stop(
  { client, append }: CommandContext,
  { id: runId, status, stop_requested }: StoppableRun,
): Promise<void> {
  if (status === "queued") {
    const seq = await append("run.stop_requested", { runId });
    await append(
      "run.finished",
      { runId, status: "stopped", problem: null },
      seq,
    );
    await client.query(
      "UPDATE run SET status = 'stopped', finished_at = now() WHERE id = $1",
      [runId],
    );
  } else if (status === "running" && !stop_requested) {
    await append("run.stop_requested", { runId });
    await client.query("UPDATE run SET stop_requested = true WHERE id = $1", [
      runId,
    ]);
  }
}

/** Sends a message to the agent that does this run. */
export function sendToRun(
  pool: Pool,
  request: Request,
  runId: string,
  text: string,
  urgent: boolean,
  files: FileRef[] = [],
): Promise<{ seq: number }> {
  const input = { runId, text, urgent, ...(files.length && { files }) };
  const command = { ...request, name: "sendToRun", input };
  return runCommand(pool, command, async ({ client, append }) => {
    const { rows } = await client.query<
      OwnedRun & {
        request_seq: number;
        agent_name: string;
        open: boolean;
      }
    >(
      `SELECT owner_id, locked, request_seq, agent_name, takes_messages AND NOT stop_requested AND status IN ('queued', 'running') AS open
       FROM run WHERE id = $1 AND session_id = $2`,
      [runId, request.sessionId],
    );
    if (!rows[0]) throw new RunNotFound();
    if (!rows[0].open) throw new RunClosed(rows[0].agent_name);
    if (isLockedFor(rows[0], request.actor)) throw new RunLocked(LOCKED);
    await checkFiles(client, request.sessionId, files);
    return { seq: await append("message.posted", input, rows[0].request_seq) };
  });
}

/** Without a repository, everything about it is null, and the commands are empty. */
export interface RunJob extends CheckoutJob {
  withoutRepository: boolean;
  /** The names of the files that came with the request. */
  files: string[];
  sessionId: string;
  requestSeq: number;
  task: string;
  /** The agent only drafts tasks. Nothing it does to the code is saved. */
  isPlan: boolean;
  /** The name of the person who asked for it. */
  askedBy: string;
  /** The name of the person who owns it now. */
  owner: string;
  /** What it may cost, in millionths of a dollar. */
  limit: number;
  /** The session's code when it began, which it starts from. Null if nothing has joined yet. */
  base: string | null;
  /** The run whose work joined last before that. */
  continues: string | null;
  /** Earlier work on the same task that it starts with, and what people want to be different. */
  revises: string | null;
  feedback: string | null;
  /** The finished work that the agent only looks at. */
  reviews: string | null;
  /** What every agent that works on the repository gets. */
  repositoryInstructions: string;
  /** Has to succeed before the work can join the session's code. */
  checkCommand: string;
  /** Who does it, as it was when the run was requested. */
  agent: RunningAgent;
}

export interface RunningAgent {
  id: string;
  name: string;
  /** The program that does the work, as the runner knows it. */
  kind: string;
  provider: string;
  /** Null for the model that the server's operator chose. */
  model: string | null;
  instructions: string;
  /** Nothing that it changes is saved. */
  isReadOnly: boolean;
  /** Where its model is, as it is when the run starts. Only for open-weight models. */
  endpoint: ModelSettings | null;
}

export interface Changes extends ChangeCount {
  patch: Buffer;
  /** Only what is different from the earlier work on the same task. */
  since?: ChangeCount & { patch: Buffer };
}

/** What event `e` came with. */
const FILE_NAMES = `(SELECT coalesce(json_agg(f.name), '[]') FROM jsonb_array_elements(e.payload->'files') x
  JOIN file f ON f.id::text = x->>'fileId')`;

/** How many runs of a workspace can work at the same time. The others wait for their turn. */
export const RUNS_PER_WORKSPACE = 3;

/**
 * For runners. Takes the oldest waiting run whose workspace has room for it, or returns null. It starts
 * from the session's newest code. Those of a paused agent wait too. Two runners never get the same one.
 * `sandboxPrice` is what this runner's sandboxes cost, in millionths of a dollar for a second.
 */
export function claimRun(
  pool: Pool,
  runnerId: string,
  sandboxPrice = 0,
): Promise<RunJob | null> {
  return transaction(pool, (client) => claim(client, runnerId, sandboxPrice));
}
async function claim(
  client: Transaction,
  runnerId: string,
  sandboxPrice: number,
): Promise<RunJob | null> {
  // One claim after another. Otherwise two of them could both see room for one more.
  await client.query("SELECT pg_advisory_xact_lock(hashtext('claimRun'))");
  const { rows } = await client.query<RunJob>(
    `UPDATE run r SET status = 'running', runner_id = $1, started_at = now(), sandbox_price = $3, base_step = (
       SELECT step_id FROM session_code c WHERE c.session_id = r.session_id AND c.project_id = r.project_id)
     FROM (
       SELECT q.id, q.project_id FROM run q JOIN session s ON s.id = q.session_id
       WHERE q.status = 'queued' AND (q.project_id IS NOT NULL OR q.without_repository)
         AND NOT EXISTS (SELECT FROM agent a WHERE a.id = q.agent_id AND a.paused) AND $2 > (
         SELECT count(*) FROM run b JOIN session bs ON bs.id = b.session_id
         WHERE b.status = 'running' AND bs.workspace_id = s.workspace_id)
       ORDER BY q.created_at LIMIT 1 FOR UPDATE OF q SKIP LOCKED) next LEFT JOIN project p ON p.id = next.project_id
     WHERE r.id = next.id
     RETURNING r.id, r.without_repository AS "withoutRepository",
       (SELECT ${FILE_NAMES} FROM event e WHERE e.session_id = r.session_id AND e.seq = r.request_seq) AS files, r.session_id AS "sessionId", r.request_seq AS "requestSeq", r.task,
       r.task_id IS NULL AND r.reviews IS NULL AS "isPlan", r.reviews, r.revises, r.feedback,
       (SELECT login FROM event e JOIN person ON person.id::text = e.actor_id
        WHERE e.session_id = r.session_id AND e.seq = r.request_seq) AS "askedBy",
       (SELECT login FROM person WHERE id = r.owner_id) AS owner,
       r.limit_micros AS "limit", r.base_step AS base,
       (SELECT run_id FROM code_step WHERE id = r.base_step) AS continues, json_build_object('id', r.agent_id, 'name', r.agent_name,
         'kind', r.agent_kind, 'provider', r.provider, 'model', r.model, 'instructions', r.instructions, 'isReadOnly', r.read_only,
         'endpoint', (SELECT ${OPEN_MODEL} FROM open_model o WHERE r.provider = 'open:' || o.id AND o.workspace_id = (
           SELECT workspace_id FROM session WHERE id = r.session_id))) AS agent,
       p.github_id::float8 AS "githubId", p.installation_id::float8 AS "installationId",
       p.full_name AS "fullName", p.default_branch AS "defaultBranch",
       coalesce(p.setup_command, '') AS "setupCommand", coalesce(p.check_command, '') AS "checkCommand",
       coalesce(p.instructions, '') AS "repositoryInstructions"`,
    [runnerId, RUNS_PER_WORKSPACE, sandboxPrice],
  );
  return rows[0] ?? null;
}

/** Ends runs that nobody is working on any more, so that people can retry them. */
export async function failAbandonedRuns(pool: Pool): Promise<void> {
  const abandoned = `(status = 'queued' AND project_id IS NULL AND NOT without_repository OR status = 'running' AND NOT EXISTS (
    SELECT FROM runner WHERE runner.id = runner_id AND last_seen_at > now() - interval '1 minute'))`;
  const { rows } = await pool.query<{
    id: string;
    session_id: string;
    request_seq: number;
    status: string;
  }>(`SELECT id, session_id, request_seq, status FROM run WHERE ${abandoned}`);
  for (const run of rows) {
    const problem =
      run.status === "queued"
        ? "The repository was disconnected before this run started."
        : "The runner stopped while the agent was working.";
    const command = {
      sessionId: run.session_id,
      key: `run:${run.id}:abandoned`,
      actor: SYSTEM,
      name: "failAbandonedRun",
      input: {},
    };
    await runCommand(pool, command, async ({ client, append }) => {
      // The sandbox lost its access when the runner was last seen, so that is when its time ended.
      const { rows } = await client.query<RunCost>(
        `UPDATE run SET status = 'failed', finished_at = now(), sandbox_seconds = greatest(0, ceil(extract(
           epoch FROM coalesce((SELECT last_seen_at FROM runner WHERE runner.id = runner_id), now()) - started_at)))
         WHERE id = $1 AND ${abandoned}
         RETURNING cost_micros::float8 AS cost, sandbox_seconds AS "sandboxSeconds"`,
        [run.id],
      );
      // Throwing keeps the key unused, because this may still be needed later.
      if (!rows[0]) throw new RunEnded();
      const result = { runId: run.id, status: "failed", problem } as const;
      await append("run.finished", { ...result, ...rows[0] }, run.request_seq);
      return {};
    }).catch((error: unknown) => {
      if (!(error instanceof RunEnded)) throw error;
    });
  }
}

type ProgressType =
  | "run.preparing"
  | "run.started"
  | "run.text"
  | "run.tool"
  | "run.message_delivered"
  | "run.usage";
type Progress = {
  [T in ProgressType]: { type: T; payload: Omit<EventPayloads[T], "runId"> };
}[ProgressType];

const agent = (job: RunJob, runnerId: string, step: number) => ({
  sessionId: job.sessionId,
  key: `run:${job.id}:${step}`,
  actor: { type: "agent", id: job.agent.id } as Actor,
  name: "runProgress",
  input: { runnerId },
});
const IS_MINE =
  "SELECT stop_requested FROM run WHERE id = $1 AND runner_id = $2 AND status = 'running'";

/**
 * Records what the agent did. The runner numbers its steps, so it can safely repeat one when it does
 * not know whether the first attempt arrived.
 */
export async function recordProgress(
  pool: Pool,
  runnerId: string,
  job: RunJob,
  step: number,
  { type, payload }: Progress,
): Promise<void> {
  const work = async ({ client, append }: CommandContext) => {
    const mine = await client.query(`${IS_MINE} FOR UPDATE`, [
      job.id,
      runnerId,
    ]);
    if (!mine.rowCount) throw new RunEnded();
    const full = { runId: job.id, ...payload } as EventPayloads[typeof type];
    await append(type, full, job.requestSeq);
    if ("commit" in full && full.commit)
      await client.query("UPDATE run SET commit_sha = $2 WHERE id = $1", [
        job.id,
        full.commit,
      ]);
    if ("cost" in full)
      await client.query("UPDATE run SET cost_micros = $2 WHERE id = $1", [
        job.id,
        full.cost,
      ]);
    return {};
  };
  await runCommand(pool, agent(job, runnerId, step), work);
}

// Not for a run that only plans, reviews or reads, whatever its runner says.
const SAVE_CHANGES = `INSERT INTO run_changes (run_id, patch, since)
  SELECT id, $2, $3 FROM run WHERE id = $1 AND task_id IS NOT NULL AND NOT read_only
  ON CONFLICT (run_id) DO UPDATE SET patch = excluded.patch, since = excluded.since`;

/** Replaces what is saved of the agent's changes while it works, and tells everyone. */
export async function recordChanges(
  pool: Pool,
  runnerId: string,
  job: RunJob,
  step: number,
  { patch, since: _, ...changes }: Changes,
): Promise<void> {
  const work = async ({ client, append }: CommandContext) => {
    const mine = await client.query(`${IS_MINE} FOR UPDATE`, [
      job.id,
      runnerId,
    ]);
    if (!mine.rowCount) throw new RunEnded();
    await client.query(SAVE_CHANGES, [job.id, patch, null]);
    await append("run.changed", { runId: job.id, changes }, job.requestSeq);
    return {};
  };
  await runCommand(pool, agent(job, runnerId, step), work);
}

/** Asks for a review of work that is just finished, if the project wants that. The owner of the run did. */
async function reviewByItself(
  context: CommandContext,
  { id, sessionId }: RunJob,
  causedBy: number,
): Promise<void> {
  const { client } = context;
  const { rows } = await client.query<{ person: string }>(
    `SELECT r.owner_id AS person FROM run r JOIN project p ON p.id = r.project_id AND p.auto_review
     WHERE r.id = $1 AND r.owner_id IS NOT NULL`,
    [id],
  );
  if (!rows[0] || !(await mayWork(client, rows[0].person, sessionId))) return;
  const request = {
    sessionId,
    actor: { type: "person", id: rows[0].person } as const,
  };
  const work = await findWork(client, sessionId, id);
  await addReview(context, request, id, work, causedBy).catch(
    (error: unknown) => {
      // Found out before anything is written. People can still decide without a review.
      if (!isMissing(error)) throw error;
    },
  );
}

export async function finishRun(
  pool: Pool,
  runnerId: string,
  job: RunJob,
  step: number,
  {
    changes,
    plan,
    asks,
    findings,
    files = [],
    unsaved = [],
    ...result
  }: RunResult &
    RunCost & {
      changes: Changes | null;
      plan?: Plan | null;
      /** The agent ended with a question to people. */
      asks?: boolean;
      /** What a reviewer found. */
      findings?: Finding[] | null;
      /** What it left for the session, and what its runner could not take. */
      files?: MadeFile[];
      unsaved?: { name: string; problem: string }[];
    },
): Promise<void> {
  await runCommand(pool, agent(job, runnerId, step), async (context) => {
    const { client, append } = context;
    const { rows } = await client.query<{ stop_requested: boolean }>(
      `UPDATE run SET status = $3, finished_at = now(), cost_micros = $4, sandbox_seconds = $5
         WHERE id = $1 AND runner_id = $2 AND status = 'running' RETURNING stop_requested`,
      [job.id, runnerId, result.status, result.cost, result.sandboxSeconds],
    );
    if (!rows[0]) throw new RunEnded();
    let count: ChangeCount | null = null;
    let since: ChangeCount | undefined;
    if (changes) {
      const { patch, since: news, ...rest } = changes;
      count = rest;
      if (news)
        since = { files: news.files, added: news.added, removed: news.removed };
      await client.query(SAVE_CHANGES, [job.id, patch, news?.patch ?? null]);
    }
    const { actor } = agent(job, runnerId, step);
    if (plan)
      await addPlan(context, job.sessionId, actor, job.requestSeq, plan);
    const failed = await saveMade(context, job, actor, job.requestSeq, files);
    const lost = [...unsaved, ...failed];
    const made = {
      ...(lost.length && { unsaved: lost }),
      ...(plan && { tasks: plan.tasks.length }),
      ...(findings && {
        findings: await saveFindings(context, job.id, findings),
      }),
    };
    // What changed something, or asks something, is only done once a person says so.
    let code: CodeState | undefined;
    if (result.status === "done" && !job.isPlan && !job.reviews)
      code = changes?.patch.length ? "separate" : "included";
    const isOver = code === "included" && !asks;
    if (isOver)
      await client.query("UPDATE run SET combined = true WHERE id = $1", [
        job.id,
      ]);

    const seq = await append(
      "run.finished",
      {
        ...{ runId: job.id, ...result, changes: count },
        ...{ ...(code && { code }), ...(asks && { asks }), ...made },
        ...(since && { since }),
      },
      job.requestSeq,
    );
    if (isOver) await startWaiting(context, job.sessionId, seq);
    if (code === "separate" && !asks && !rows[0].stop_requested)
      await reviewByItself(context, job, seq);
    return {};
  });
}

/** One thing that was said in a session, for an agent to read. */
export interface Said {
  seq: number;
  /** A person's name, or null when an agent said it. */
  from: string | null;
  /** The agent that said it or that it was for. Null for what people said to each other. */
  agent: string | null;
  /** Whether that is the agent that reads this now. */
  isReader: boolean;
  text: string;
  /** How the agent's run ended, when this is its answer. */
  status: RunResult["status"] | null;
  /** Whether what that run did is in the code that the reader starts from. */
  isInCode: boolean;
  /** The names of the files that came with it. */
  files: string[];
}

/** The run that this one tries again, the one before that, and so on. */
const RETRIED = `WITH RECURSIVE retried AS (
  SELECT retry_of AS id FROM run WHERE id = $3
  UNION SELECT r.retry_of FROM run r JOIN retried ON r.id = retried.id)`;

/**
 * For runners. What people sent to the runs that this one tries again, oldest first. The work of those
 * runs is gone, so this run has to do it too, whether or not their agents got it.
 */
export async function readRetriedMessages(
  pool: Pool,
  job: RunJob,
): Promise<RunMessage[]> {
  const { rows } = await pool.query<RunMessage>(
    `${RETRIED} SELECT e.seq, e.payload->>'text' AS text, (e.payload->>'urgent')::boolean AS urgent,
       coalesce(e.payload->'files', '[]') AS files, ${FILE_NAMES} AS names,
       (SELECT login FROM person WHERE id::text = e.actor_id) AS "from"
     FROM event e WHERE e.session_id = $1 AND e.seq < $2 AND e.type = 'message.posted'
       AND e.payload->>'runId' IN (SELECT id::text FROM retried) ORDER BY e.seq`,
    [job.sessionId, job.requestSeq, job.id],
  );
  return rows;
}

/**
 * What people and agents said before this run, oldest first. Leaves out what readRetriedMessages
 * returns. Reaches back 100 entries at most.
 */
export async function readConversation(
  pool: Pool,
  job: RunJob,
): Promise<Said[]> {
  const { rows } = await pool.query<Said>(
    `${RETRIED}, step AS (
       SELECT * FROM code_step WHERE id = $5::uuid
       UNION ALL SELECT s.* FROM code_step s JOIN step ON s.id = step.previous),
     code AS (
       SELECT run_id AS id FROM step UNION SELECT unnest($6::uuid[])
       UNION SELECT r.revises FROM run r JOIN code ON r.id = code.id)
     SELECT e.seq, p.login AS "from", ${FILE_NAMES} AS files,
       r.agent_name AS agent, coalesce(r.agent_id = $4, false) AS "isReader",
       CASE WHEN e.type = 'run.finished' THEN e.payload->>'status' END AS status,
       coalesce(r.task_id IS NULL OR NOT e.payload ? 'code' OR e.payload->>'code' = 'included'
         OR r.id IN (SELECT id FROM code WHERE id IS NOT NULL), true) AS "isInCode",
       coalesce(CASE e.type
         WHEN 'run.requested' THEN coalesce(e.payload->>'feedback', e.payload->>'task')
         WHEN 'message.posted' THEN e.payload->>'text'
         ELSE (SELECT string_agg(t.payload->>'text', '' ORDER BY t.seq) FROM event t
           WHERE t.session_id = e.session_id AND t.type = 'run.text' AND t.seq < e.seq
             AND t.payload->>'runId' = e.payload->>'runId'
             AND t.seq > (SELECT coalesce(max(o.seq), 0) FROM event o WHERE o.session_id = e.session_id
               AND o.type = 'run.tool' AND o.payload->>'runId' = e.payload->>'runId'))
       END, '') AS text
     FROM event e LEFT JOIN person p ON e.actor_type = 'person' AND p.id::text = e.actor_id
       LEFT JOIN run r ON r.id::text = e.payload->>'runId'
     WHERE e.session_id = $1 AND e.seq < $2 AND e.type IN ('message.posted', 'run.requested', 'run.finished')
       AND NOT (e.type = 'message.posted' AND coalesce(e.payload->>'runId' IN (
         SELECT id::text FROM retried WHERE id IS NOT NULL), false))
     ORDER BY e.seq DESC LIMIT 100`,
    [
      ...[job.sessionId, job.requestSeq, job.id, job.agent.id, job.base],
      [job.revises, job.reviews].filter(Boolean),
    ],
  );
  return rows.reverse();
}

export interface RunMessage {
  seq: number;
  from: string;
  text: string;
  urgent: boolean;
  /** What came with it, and the names of that. */
  files: FileRef[];
  names: string[];
}
const MESSAGES = `FROM event e WHERE e.session_id = $1 AND e.seq > $2 AND e.type IN ('message.posted', 'run.handed_over')
  AND e.payload->>'runId' = $3::text`;

/** What an agent is told when its run has another owner. GitHub names have no spaces, so no person is called this. */
const NEW_OWNER = `(SELECT login FROM person WHERE id::text = e.payload->>'to') ||
  ' owns this run now. Put your questions to them, and let them decide what the owner decides. Carry on with your task.'`;

/** For runners. The messages for a run that came after number `after`, oldest first. */
export async function readRunMessages(
  pool: Pool,
  job: RunJob,
  after: number,
): Promise<RunMessage[]> {
  const { rows } = await pool.query<RunMessage>(
    `SELECT e.seq, coalesce(e.payload->>'text', ${NEW_OWNER}) AS text,
       coalesce((e.payload->>'urgent')::boolean, false) AS urgent,
       coalesce(e.payload->'files', '[]') AS files, ${FILE_NAMES} AS names,
       CASE e.type WHEN 'run.handed_over' THEN 'the Buildmoot system'
         ELSE (SELECT login FROM person WHERE id::text = e.actor_id) END AS "from" ${MESSAGES} ORDER BY e.seq`,
    [job.sessionId, after, job.id],
  );
  return rows;
}

/**
 * For runners. Ends the time in which a run takes messages. Returns false, and changes nothing, if
 * there is a message after number `after` that the agent still has to get.
 */
export function closeRun(
  pool: Pool,
  runnerId: string,
  job: RunJob,
  after: number,
): Promise<boolean> {
  return transaction(pool, async (client) => {
    // Whoever sends a message holds this lock too, so none can slip in between.
    await client.query("SELECT FROM session WHERE id = $1 FOR UPDATE", [
      job.sessionId,
    ]);
    const mine = await client.query(IS_MINE, [job.id, runnerId]);
    if (!mine.rowCount) throw new RunEnded();
    const { rowCount } = await client.query(
      `UPDATE run SET takes_messages = false WHERE id = $3::text::uuid AND NOT EXISTS (SELECT ${MESSAGES})`,
      [job.sessionId, after, job.id],
    );
    return rowCount === 1;
  });
}

/**
 * The changes of a run as a Git patch, for someone in its workspace. With `onlySince`, those that came
 * after the earlier work on the same task.
 */
export async function readChanges(
  pool: Pool,
  personId: string,
  sessionId: string,
  runId: string,
  onlySince = false,
): Promise<Buffer> {
  const { rows } = await pool.query<{ patch: Buffer | null }>(
    `SELECT CASE WHEN $4 THEN since ELSE patch END AS patch FROM run_changes JOIN run r ON r.id = run_id JOIN session s ON s.id = r.session_id
     JOIN member m ON m.workspace_id = s.workspace_id AND m.person_id = $1
     WHERE s.id = $2 AND r.id = $3`,
    [personId, sessionId, runId, onlySince],
  );
  if (!rows[0]?.patch) throw new RunNotFound();
  return rows[0].patch;
}

/** Whether someone asked to stop this run. Throws RunEnded when it is no longer this runner's. */
export async function isStopRequested(
  pool: Pool,
  runnerId: string,
  job: RunJob,
): Promise<boolean> {
  const { rows } = await pool.query<{ stop_requested: boolean }>(IS_MINE, [
    job.id,
    runnerId,
  ]);
  if (!rows[0]) throw new RunEnded();
  return rows[0].stop_requested;
}
