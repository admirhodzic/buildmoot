import type {
  ChangeCount,
  Actor,
  EventPayloads,
  RunCost,
  RunResult,
} from "@buildmoot/shared";
import { runCommand, type CommandContext, type Request } from "./events.ts";
import { transaction, type Pool } from "./index.ts";
import { ProjectNotFound, type CheckoutJob } from "./projects.ts";

/** There is no such run in this session, or it cannot be retried. */
export class RunNotFound extends Error {}
/** An agent is already waiting or working in this session. */
export class RunActive extends Error {}
/** The run has ended or is about to, so its agent would not get a message any more. */
export class RunClosed extends Error {}
/** The workspace has no key for the model yet. */
export class KeyMissing extends Error {}
/** The run is over, or it belongs to another runner. Whoever gets this must stop working on it. */
export class RunEnded extends Error {}

const SYSTEM: Actor = { type: "system", id: "buildmoot" };

interface NewRun {
  projectId: string | null;
  task: string;
  retryOf: string | null;
}

async function addRun(
  { client, append }: CommandContext,
  sessionId: string,
  { projectId, task, retryOf }: NewRun,
): Promise<{ runId: string }> {
  const active = await client.query(
    "SELECT FROM run WHERE session_id = $1 AND status IN ('queued', 'running')",
    [sessionId],
  );
  if (active.rowCount) throw new RunActive();
  const { rows } = await client.query<{
    id: string;
    full_name: string;
    limit: number;
    has_key: boolean;
  }>(
    `SELECT gen_random_uuid() AS id, p.full_name, w.run_limit_micros AS limit,
       EXISTS (SELECT FROM provider_key k WHERE k.workspace_id = w.id) AS has_key
     FROM project p JOIN session s USING (workspace_id) JOIN workspace w ON w.id = workspace_id
     WHERE p.id = $1 AND s.id = $2`,
    [projectId, sessionId],
  );
  if (!rows[0]) throw new ProjectNotFound();
  if (!rows[0].has_key) throw new KeyMissing();
  const { id: runId, full_name: repository, limit } = rows[0];
  // Builds on the newest finished work. What a stopped or failed run left behind is not built on.
  const previous = await client.query<{ id: string }>(
    `SELECT id FROM run JOIN run_changes ON run_id = id
     WHERE session_id = $1 AND project_id = $2 AND status = 'done' AND commit_sha IS NOT NULL
     ORDER BY request_seq DESC LIMIT 1`,
    [sessionId, projectId],
  );
  const continues = previous.rows[0]?.id ?? null;
  const seq = await append("run.requested", {
    runId,
    repository,
    task,
    retryOf,
    limit,
    continues,
  });
  await client.query(
    `INSERT INTO run (id, session_id, project_id, task, retry_of, request_seq, limit_micros, continues)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      runId,
      sessionId,
      projectId,
      task.toWellFormed().replaceAll("\0", ""),
      retryOf,
      seq,
      limit,
      continues,
    ],
  );
  return { runId };
}

/** Asks an agent to do a task on a project of the session's workspace. */
export function startRun(
  pool: Pool,
  request: Request,
  projectId: string,
  task: string,
): Promise<{ runId: string }> {
  const command = { ...request, name: "startRun", input: { projectId, task } };
  return runCommand(pool, command, (context) =>
    addRun(context, request.sessionId, { projectId, task, retryOf: null }),
  );
}

/** Starts a run again from where it began, on a new copy of the code. */
export function retryRun(
  pool: Pool,
  request: Request,
  runId: string,
): Promise<{ runId: string }> {
  const command = { ...request, name: "retryRun", input: { runId } };
  return runCommand(pool, command, async (context) => {
    const { rows } = await context.client.query<Omit<NewRun, "retryOf">>(
      `SELECT project_id AS "projectId", task FROM run
       WHERE id = $1 AND session_id = $2 AND status IN ('stopped', 'failed')`,
      [runId, request.sessionId],
    );
    if (!rows[0]) throw new RunNotFound();
    return addRun(context, request.sessionId, { ...rows[0], retryOf: runId });
  });
}

/** Stops a run at once if no runner has it yet. Otherwise its runner stops it. */
export function stopRun(
  pool: Pool,
  request: Request,
  runId: string,
): Promise<object> {
  const command = { ...request, name: "stopRun", input: { runId } };
  return runCommand(pool, command, async ({ client, append }) => {
    const { rows } = await client.query<{
      status: string;
      stop_requested: boolean;
    }>(
      "SELECT status, stop_requested FROM run WHERE id = $1 AND session_id = $2 FOR UPDATE",
      [runId, request.sessionId],
    );
    const run = rows[0];
    if (!run) throw new RunNotFound();
    if (run.status === "queued") {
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
    } else if (run.status === "running" && !run.stop_requested) {
      await append("run.stop_requested", { runId });
      await client.query("UPDATE run SET stop_requested = true WHERE id = $1", [
        runId,
      ]);
    }
    return {}; // stopping a run that has ended is not a mistake
  });
}

/** Sends a message to the agent that does this run. Anyone in the session can. */
export function sendToRun(
  pool: Pool,
  request: Request,
  runId: string,
  text: string,
  urgent: boolean,
): Promise<{ seq: number }> {
  const input = { runId, text, urgent };
  const command = { ...request, name: "sendToRun", input };
  return runCommand(pool, command, async ({ client, append }) => {
    const { rows } = await client.query<{ request_seq: number; open: boolean }>(
      `SELECT request_seq, takes_messages AND NOT stop_requested AND status IN ('queued', 'running') AS open
       FROM run WHERE id = $1 AND session_id = $2`,
      [runId, request.sessionId],
    );
    if (!rows[0]) throw new RunNotFound();
    if (!rows[0].open) throw new RunClosed();
    return { seq: await append("message.posted", input, rows[0].request_seq) };
  });
}

export interface RunJob extends CheckoutJob {
  sessionId: string;
  requestSeq: number;
  task: string;
  /** The name of the person who asked for it. */
  owner: string;
  /** What it may cost, in millionths of a dollar. */
  limit: number;
  /** The run whose changes this one builds on. */
  continues: string | null;
}

export interface Changes extends ChangeCount {
  patch: Buffer;
}

/** For runners. Takes the oldest waiting run, or returns null. Two runners never get the same one. */
export async function claimRun(
  pool: Pool,
  runnerId: string,
): Promise<RunJob | null> {
  const { rows } = await pool.query<RunJob>(
    `UPDATE run r SET status = 'running', runner_id = $1, started_at = now()
     FROM project p
     WHERE p.id = r.project_id AND r.id = (
       SELECT id FROM run WHERE status = 'queued' AND project_id IS NOT NULL
       ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING r.id, r.session_id AS "sessionId", r.request_seq AS "requestSeq", r.task,
       (SELECT login FROM event e JOIN person ON person.id::text = e.actor_id
        WHERE e.session_id = r.session_id AND e.seq = r.request_seq) AS owner,
       r.limit_micros AS "limit", r.continues, p.github_id::float8 AS "githubId", p.installation_id::float8 AS "installationId",
       p.full_name AS "fullName", p.default_branch AS "defaultBranch", p.setup_command AS "setupCommand"`,
    [runnerId],
  );
  return rows[0] ?? null;
}

/** Ends runs that nobody is working on any more, so that people can retry them. */
export async function failAbandonedRuns(pool: Pool): Promise<void> {
  const abandoned = `(status = 'queued' AND project_id IS NULL OR status = 'running' AND NOT EXISTS (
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
  actor: { type: "agent", id: "claude" } as Actor,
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
    if ("commit" in full)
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

const SAVE_CHANGES = `INSERT INTO run_changes (run_id, patch) VALUES ($1, $2)
  ON CONFLICT (run_id) DO UPDATE SET patch = excluded.patch`;

/** Replaces what is saved of the agent's changes while it works, and tells everyone. */
export async function recordChanges(
  pool: Pool,
  runnerId: string,
  job: RunJob,
  step: number,
  { patch, ...changes }: Changes,
): Promise<void> {
  const work = async ({ client, append }: CommandContext) => {
    const mine = await client.query(`${IS_MINE} FOR UPDATE`, [
      job.id,
      runnerId,
    ]);
    if (!mine.rowCount) throw new RunEnded();
    await client.query(SAVE_CHANGES, [job.id, patch]);
    await append("run.changed", { runId: job.id, changes }, job.requestSeq);
    return {};
  };
  await runCommand(pool, agent(job, runnerId, step), work);
}

export async function finishRun(
  pool: Pool,
  runnerId: string,
  job: RunJob,
  step: number,
  { changes, ...result }: RunResult & RunCost & { changes: Changes | null },
): Promise<void> {
  await runCommand(
    pool,
    agent(job, runnerId, step),
    async ({ client, append }) => {
      const { rowCount } = await client.query(
        `UPDATE run SET status = $3, finished_at = now(), cost_micros = $4, sandbox_seconds = $5
         WHERE id = $1 AND runner_id = $2 AND status = 'running'`,
        [job.id, runnerId, result.status, result.cost, result.sandboxSeconds],
      );
      if (!rowCount) throw new RunEnded();
      let count: ChangeCount | null = null;
      if (changes) {
        const { patch, ...rest } = changes;
        count = rest;
        await client.query(SAVE_CHANGES, [job.id, patch]);
      }
      await append(
        "run.finished",
        { runId: job.id, ...result, changes: count },
        job.requestSeq,
      );
      return {};
    },
  );
}

/** One thing that was said in a session, for an agent to read. */
export interface Said {
  seq: number;
  /** A person's name, or null for the agent. */
  from: string | null;
  isForAgent: boolean;
  text: string;
  /** How the agent's run ended, when this is its answer. */
  status: RunResult["status"] | null;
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
       (SELECT login FROM person WHERE id::text = e.actor_id) AS "from"
     FROM event e WHERE e.session_id = $1 AND e.seq < $2 AND e.type = 'message.posted'
       AND e.payload->>'runId' IN (SELECT id::text FROM retried) ORDER BY e.seq`,
    [job.sessionId, job.requestSeq, job.id],
  );
  return rows;
}

/**
 * What people and the agent said before this run, oldest first. Leaves out what readRetriedMessages
 * returns. Reaches back 100 entries at most.
 */
export async function readConversation(
  pool: Pool,
  job: RunJob,
): Promise<Said[]> {
  const { rows } = await pool.query<Said>(
    `${RETRIED} SELECT e.seq, p.login AS "from",
       e.type = 'run.requested' OR e.payload ? 'runId' AND e.type = 'message.posted' AS "isForAgent",
       CASE WHEN e.type = 'run.finished' THEN e.payload->>'status' END AS status,
       coalesce(CASE e.type
         WHEN 'run.requested' THEN e.payload->>'task'
         WHEN 'message.posted' THEN e.payload->>'text'
         ELSE (SELECT string_agg(t.payload->>'text', '' ORDER BY t.seq) FROM event t
           WHERE t.session_id = e.session_id AND t.type = 'run.text' AND t.seq < e.seq
             AND t.payload->>'runId' = e.payload->>'runId'
             AND t.seq > (SELECT coalesce(max(o.seq), 0) FROM event o WHERE o.session_id = e.session_id
               AND o.type = 'run.tool' AND o.payload->>'runId' = e.payload->>'runId'))
       END, '') AS text
     FROM event e LEFT JOIN person p ON e.actor_type = 'person' AND p.id::text = e.actor_id
     WHERE e.session_id = $1 AND e.seq < $2 AND e.type IN ('message.posted', 'run.requested', 'run.finished')
       AND NOT (e.type = 'message.posted' AND coalesce(e.payload->>'runId' IN (
         SELECT id::text FROM retried WHERE id IS NOT NULL), false))
     ORDER BY e.seq DESC LIMIT 100`,
    [job.sessionId, job.requestSeq, job.id],
  );
  return rows.reverse();
}

export interface RunMessage {
  seq: number;
  from: string;
  text: string;
  urgent: boolean;
}
const MESSAGES = `FROM event e WHERE e.session_id = $1 AND e.seq > $2 AND e.type = 'message.posted'
  AND e.payload->>'runId' = $3::text`;

/** For runners. The messages for a run that came after number `after`, oldest first. */
export async function readRunMessages(
  pool: Pool,
  job: RunJob,
  after: number,
): Promise<RunMessage[]> {
  const { rows } = await pool.query<RunMessage>(
    `SELECT e.seq, e.payload->>'text' AS text, (e.payload->>'urgent')::boolean AS urgent,
       (SELECT login FROM person WHERE id::text = e.actor_id) AS "from" ${MESSAGES} ORDER BY e.seq`,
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

/** For runners. Where the code of an earlier run started, and what was changed since. */
export async function readFinishedWork(
  pool: Pool,
  runId: string,
): Promise<{ commit: string; patch: Buffer }> {
  const { rows } = await pool.query<{ commit: string; patch: Buffer }>(
    "SELECT commit_sha AS commit, patch FROM run JOIN run_changes ON run_id = id WHERE id = $1",
    [runId],
  );
  if (!rows[0]) throw new RunNotFound();
  return rows[0];
}

/** The changes of a run as a Git patch, for someone in its workspace. */
export async function readChanges(
  pool: Pool,
  personId: string,
  sessionId: string,
  runId: string,
): Promise<Buffer> {
  const { rows } = await pool.query<{ patch: Buffer }>(
    `SELECT patch FROM run_changes JOIN run r ON r.id = run_id JOIN session s ON s.id = r.session_id
     JOIN member m ON m.workspace_id = s.workspace_id AND m.person_id = $1
     WHERE s.id = $2 AND r.id = $3`,
    [personId, sessionId, runId],
  );
  if (!rows[0]) throw new RunNotFound();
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
