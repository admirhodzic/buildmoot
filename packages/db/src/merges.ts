import { randomUUID } from "node:crypto";
import type { Actor, ChangeCount, MergeOutcome } from "@buildmoot/shared";
import {
  clean,
  runCommand,
  type CommandContext,
  type Request,
} from "./events.ts";
import type { Pool, Transaction } from "./index.ts";
import { ProjectNotFound, type CheckoutJob } from "./projects.ts";
import { mayWork } from "./roles.ts";
import { addRun, isMissing, RunNotFound } from "./runs.ts";
import { startWaiting, TaskProblem } from "./tasks.ts";

/** The attempt is over, or it belongs to another runner. */
export class MergeEnded extends Error {}

const SYSTEM: Actor = { type: "system", id: "buildmoot" };

/** Finished work that is not part of the session's code yet. */
export interface Work {
  taskId: string;
  projectId: string | null;
  withoutRepository: boolean;
  /** What its agent was asked to do. */
  task: string;
  title: string;
  /** Who works on the task now. */
  agentId: string;
  /** Who did this work, and with whose model. */
  doneBy: string;
  provider: string;
  hasChanges: boolean;
  /** The approval that waits for its turn or is being worked on. */
  mergeId: string | null;
}

/** Finds work that a person wants to decide on. It must be the newest on its task. */
export async function findWork(
  client: Transaction,
  sessionId: string,
  runId: string,
): Promise<Work> {
  const { rows } = await client.query<
    Work & { status: string; combined: boolean; isNewest: boolean }
  >(
    `SELECT r.task_id AS "taskId", r.project_id AS "projectId", r.without_repository AS "withoutRepository", r.task, t.title,
       coalesce(t.agent_id, r.agent_id) AS "agentId", r.agent_id AS "doneBy", r.provider, r.status, r.combined,
       EXISTS (SELECT FROM run_changes WHERE run_id = r.id AND length(patch) > 0) AS "hasChanges",
       NOT EXISTS (SELECT FROM run n WHERE n.task_id = r.task_id AND n.request_seq > r.request_seq) AS "isNewest",
       (SELECT id FROM merge WHERE run_id = r.id AND status IN ('queued', 'running')) AS "mergeId"
     FROM run r JOIN task t ON t.id = r.task_id WHERE r.id = $1 AND r.session_id = $2`,
    [runId, sessionId],
  );
  const work = rows[0];
  if (!work) throw new RunNotFound();
  if (work.combined)
    throw new TaskProblem("This work is already part of the session’s code.");
  if (!work.isNewest)
    throw new TaskProblem(
      "An agent has worked on this task again. Look at the newest work instead.",
    );
  if (work.status !== "done")
    throw new TaskProblem("This work is not finished.");
  return work;
}

/** A person allows finished work to become part of the session's code, once it has its turn. */
export function approveWork(
  pool: Pool,
  request: Request,
  runId: string,
): Promise<object> {
  const { sessionId, actor } = request;
  const command = { ...request, name: "approveWork", input: { runId } };
  return runCommand(pool, command, async (context) => {
    const { client, append } = context;
    if (actor.type !== "person")
      throw new Error("Only a person can approve work");
    const work = await findWork(client, sessionId, runId);
    if (work.mergeId) return {}; // someone else was faster
    if (work.hasChanges && !work.projectId)
      throw new TaskProblem("This repository is no longer connected.");
    const seq = await append("work.approved", { runId });
    if (work.hasChanges)
      await client.query(
        "INSERT INTO merge (session_id, run_id, approved_by, request_seq) VALUES ($1, $2, $3, $4)",
        [sessionId, runId, actor.id, seq],
      );
    else {
      const nothing = { checked: false, changes: null, commit: null };
      await join(context, sessionId, runId, seq, {
        ...{ result: "joined", ...nothing },
      });
    }
    return {};
  });
}

async function join(
  context: CommandContext,
  sessionId: string,
  runId: string,
  causedBy: number,
  outcome: MergeOutcome & { result: "joined" },
) {
  const { client, append } = context;
  await client.query("UPDATE run SET combined = true WHERE id = $1", [runId]);
  const event = { runId, ...outcome };
  const seq = await append("merge.finished", event, causedBy, SYSTEM);
  await startWaiting(context, sessionId, seq);
}

/** Takes back approvals of work that has not joined yet. Without a `runId`, all of the session's. */
export async function withdrawApprovals(
  { client, append }: CommandContext,
  sessionId: string,
  runId: string | null = null,
): Promise<void> {
  const { rows } = await client.query<{ run_id: string }>(
    `WITH ended AS (UPDATE merge SET status = 'withdrawn' WHERE session_id = $1
       AND status IN ('queued', 'running') AND ($2::uuid IS NULL OR run_id = $2) RETURNING run_id, request_seq)
     SELECT run_id FROM ended ORDER BY request_seq`,
    [sessionId, runId],
  );
  for (const row of rows)
    await append("work.approval_withdrawn", { runId: row.run_id });
}

export function withdrawApproval(
  pool: Pool,
  request: Request,
  runId: string,
): Promise<object> {
  const command = { ...request, name: "withdrawApproval", input: { runId } };
  return runCommand(pool, command, async (context) => {
    await withdrawApprovals(context, request.sessionId, runId);
    return {}; // if it has joined by now, the person sees that
  });
}

/** A person sends finished work back to the task's agent, with findings of a review if they want. */
export function reviseWork(
  pool: Pool,
  request: Request,
  runId: string,
  text: string,
  findingIds: string[] = [],
): Promise<{ runId: string }> {
  const { sessionId } = request;
  const input = { runId, text, findings: findingIds };
  const command = { ...request, name: "reviseWork", input };
  return runCommand(pool, command, async (context) => {
    const { client } = context;
    const work = await findWork(client, sessionId, runId);
    const { rows } = await client.query<{
      id: string;
      file: string;
      line: number | null;
      text: string;
    }>(
      `UPDATE finding f SET status = 'sent' FROM run r
       WHERE r.id = f.review_id AND r.reviews = $1 AND f.id = ANY ($2::uuid[]) AND f.status = 'open'
       RETURNING f.id, f.file, f.line, f.text`,
      [runId, findingIds],
    );
    if (rows.length !== new Set(findingIds).size)
      throw new TaskProblem(
        "Someone has already dealt with one of these findings. Look at them again.",
      );
    const findings = findingIds.map((id) => rows.find((f) => f.id === id)!);
    const feedback = [
      clean(text).trim(),
      findings.length &&
        `A reviewer found these problems. Fix each one, unless it is a mistake; then say why:\n${findings
          .map((f) => `- ${f.file}${f.line ? `:${f.line}` : ""}: ${f.text}`)
          .join("\n")}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    if (!feedback) throw new TaskProblem("Say what should be different.");
    return addRun(context, request, {
      ...{ projectId: work.projectId, taskId: work.taskId, task: work.task },
      ...{ agentId: work.agentId, retryOf: null, feedback },
      withoutRepository: work.withoutRepository,
      findings: findingIds,
    });
  });
}

export interface MergeJob extends CheckoutJob {
  sessionId: string;
  runId: string;
  requestSeq: number;
  attempt: number;
  checkCommand: string;
  /** The session's code now. Null if this is the first work that joins. */
  head: string | null;
}

/** After this many runners stopped in the middle, something about the work itself may be the reason. */
const MAX_ATTEMPTS = 3;

/**
 * For runners. Takes the work that was approved first, or returns null. Only one of a session is worked
 * on at a time, so nothing else changes the session's code meanwhile.
 */
export async function claimMerge(
  pool: Pool,
  runnerId: string,
): Promise<MergeJob | null> {
  const { rows } = await pool.query<{ id: string; sessionId: string }>(
    `SELECT m.id, m.session_id AS "sessionId" FROM merge m JOIN run ON run.id = m.run_id
     WHERE m.status = 'queued' AND run.project_id IS NOT NULL AND NOT EXISTS (
       SELECT FROM merge o WHERE o.session_id = m.session_id AND (o.status = 'running'
         OR o.status = 'queued' AND o.request_seq < m.request_seq))
     ORDER BY m.created_at, m.id LIMIT 1`,
  );
  if (!rows[0]) return null;
  const { id, sessionId } = rows[0];
  const command = {
    ...{ sessionId, key: `merge:${id}:claim:${randomUUID()}` },
    ...{ actor: SYSTEM, name: "claimMerge", input: {} },
  };
  // Holds the session's lock, so that two runners cannot both take it.
  return runCommand(pool, command, async ({ client, append }) => {
    const { rows } = await client.query<MergeJob>(
      `UPDATE merge m SET status = 'running', runner_id = $2, attempts = attempts + 1
       FROM run r JOIN project p ON p.id = r.project_id
       WHERE m.id = $1 AND m.status = 'queued' AND r.id = m.run_id AND NOT EXISTS (
         SELECT FROM merge o WHERE o.session_id = m.session_id AND o.status = 'running')
       RETURNING m.id, m.session_id AS "sessionId", m.run_id AS "runId", m.request_seq AS "requestSeq",
         m.attempts AS attempt, (SELECT step_id FROM session_code c
           WHERE c.session_id = m.session_id AND c.project_id = p.id) AS head,
         p.github_id::float8 AS "githubId", p.installation_id::float8 AS "installationId",
         p.full_name AS "fullName", p.default_branch AS "defaultBranch",
         p.setup_command AS "setupCommand", p.check_command AS "checkCommand"`,
      [id, runnerId],
    );
    const job = rows[0];
    if (!job) throw new MergeEnded();
    const { runId, requestSeq } = job;
    await append("merge.started", { runId }, requestSeq);
    return job;
  }).catch((error: unknown) => {
    if (error instanceof MergeEnded) return null; // another runner was faster
    throw error;
  });
}

/** What a runner made of an approval. */
export type MergeResult =
  | {
      result: "joined";
      checked: boolean;
      commit: string;
      /** All of the session's code, compared with `commit`. */
      changes: ChangeCount & { patch: Buffer };
    }
  | { result: "conflict"; files: string[]; output: string }
  | { result: "checks"; output: string }
  | { result: "problem"; problem: string; output?: string };

const IS_MINE = "status = 'running' AND runner_id = $5";
/** What people see of a command's output. */
const MAX_SHOWN = 8000;

/**
 * For runners. Safe to repeat. Work that does not fit or fails the checks goes back to its agent at
 * once, and a person has to approve it again after that.
 */
export async function finishMerge(
  pool: Pool,
  runnerId: string,
  job: Pick<MergeJob, "id" | "sessionId" | "runId" | "requestSeq" | "attempt">,
  result: MergeResult,
): Promise<void> {
  await end(pool, job, `finish:${job.attempt}`, result, IS_MINE, [runnerId]);
}

/** For a runner that stops. Another one can begin at once. */
export async function releaseMerge(
  pool: Pool,
  runnerId: string,
  { id }: Pick<MergeJob, "id">,
): Promise<void> {
  await pool.query(
    "UPDATE merge SET status = 'queued', attempts = attempts - 1 WHERE id = $1 AND runner_id = $2 AND status = 'running'",
    [id, runnerId],
  );
}

const IS_ABANDONED = `(status = 'running' AND NOT EXISTS (
  SELECT FROM runner WHERE runner.id = runner_id AND last_seen_at > now() - interval '1 minute'))`;

/** Puts work back in the queue when its runner has stopped, so that it is neither lost nor joins twice. */
export async function requeueAbandonedMerges(pool: Pool): Promise<void> {
  await pool.query(
    `UPDATE merge SET status = 'queued' WHERE attempts < ${MAX_ATTEMPTS} AND ${IS_ABANDONED}`,
  );
  const isLost = `(${IS_ABANDONED} OR status = 'queued' AND (SELECT project_id FROM run WHERE run.id = run_id) IS NULL)`;
  const { rows } = await pool.query(
    `SELECT id, session_id AS "sessionId", run_id AS "runId", request_seq AS "requestSeq", status
     FROM merge WHERE ${isLost}`,
  );
  for (const job of rows) {
    const problem =
      job.status === "queued"
        ? "The repository was disconnected before this had its turn."
        : `The runner stopped ${MAX_ATTEMPTS} times while it was combining this. You can approve it again.`;
    const result = { result: "problem", problem } as const;
    await end(pool, job, "abandoned", result, isLost, []).catch(
      (error: unknown) => {
        if (!(error instanceof MergeEnded)) throw error;
      },
    );
  }
}

async function end(
  pool: Pool,
  job: Pick<MergeJob, "id" | "sessionId" | "runId" | "requestSeq">,
  step: string,
  result: MergeResult,
  condition: string,
  values: unknown[],
) {
  const { id, sessionId, runId, requestSeq } = job;
  const command = {
    ...{ sessionId, key: `merge:${id}:${step}`, actor: SYSTEM },
    ...{ name: "endMerge", input: {} },
  };
  await runCommand(pool, command, async (context) => {
    const { client, append } = context;
    const { rows } = await client.query<{ approved_by: string }>(
      `UPDATE merge SET status = $2, files = $3, output = $4
       WHERE id = $1 AND status IN ('queued', 'running') AND ${condition} RETURNING approved_by`,
      [
        ...[id, result.result],
        "files" in result ? result.files.map(clean) : [],
        clean(("output" in result && result.output) || ""),
        ...values,
      ],
    );
    if (!rows[0]) throw new MergeEnded();
    if (result.result === "joined") {
      const { patch, ...changes } = result.changes;
      const { checked, commit } = result;
      await client.query(
        `WITH step AS (
           INSERT INTO code_step (session_id, run_id, previous, commit_sha, patch)
           SELECT r.session_id, r.id, c.step_id, $2, $3
           FROM run r LEFT JOIN session_code c ON c.session_id = r.session_id AND c.project_id = r.project_id
           WHERE r.id = $1 RETURNING id)
         INSERT INTO session_code (session_id, project_id, step_id)
         SELECT r.session_id, r.project_id, step.id FROM run r, step WHERE r.id = $1 AND r.project_id IS NOT NULL
         ON CONFLICT (session_id, project_id) DO UPDATE SET step_id = excluded.step_id`,
        [runId, commit, patch],
      );
      const outcome = { result: "joined", checked, changes, commit } as const;
      return (await join(context, sessionId, runId, requestSeq, outcome), {});
    }
    const outcome: MergeOutcome =
      result.result === "conflict"
        ? { result: "conflict", files: result.files }
        : { ...result, output: result.output?.slice(-MAX_SHOWN) ?? "" };
    const seq = await append(
      "merge.finished",
      { runId, ...outcome },
      requestSeq,
    );
    if (result.result === "problem") return {};
    const work = await findWork(client, sessionId, runId);
    const actor = { type: "person", id: rows[0].approved_by } as const;
    // Someone else can send the work back.
    if (!(await mayWork(client, actor.id, sessionId))) return {};
    await addRun(
      context,
      { sessionId, actor },
      {
        ...{ projectId: work.projectId, taskId: work.taskId, task: work.task },
        ...{ agentId: work.agentId, retryOf: null, causedBy: seq },
        withoutRepository: work.withoutRepository,
        because: result.result,
      },
    ).catch((error: unknown) => {
      // A person can send the work back later.
      if (!isMissing(error)) throw error;
    });
    return {};
  });
}

/** For runners. All of a session's code after one of its steps, as changes since its starting commit. */
export async function readStep(
  pool: Pool,
  id: string,
): Promise<{ commit: string; patch: Buffer }> {
  const { rows } = await pool.query<{ commit: string; patch: Buffer }>(
    "SELECT commit_sha AS commit, patch FROM code_step WHERE id = $1",
    [id],
  );
  if (!rows[0]) throw new Error(`There is no code step ${id}`);
  return rows[0];
}

export interface SavedWork {
  /** The code that it started from: a commit, and what the session had changed since. */
  commit: string;
  base: Buffer;
  /** What was changed after that. */
  patch: Buffer;
}
/** For runners. What a run did. Nothing if it never began. */
export async function readWork(pool: Pool, runId: string): Promise<SavedWork> {
  const { rows } = await pool.query<SavedWork>(
    `SELECT r.commit_sha AS commit, coalesce(s.patch, '') AS base, coalesce(c.patch, '') AS patch
     FROM run r LEFT JOIN code_step s ON s.id = r.base_step LEFT JOIN run_changes c ON c.run_id = r.id
     WHERE r.id = $1 AND r.commit_sha IS NOT NULL`,
    [runId],
  );
  if (!rows[0]) throw new RunNotFound();
  return rows[0];
}

/** For runners. What the agent of a run was asked to do. */
export async function readRequest(
  pool: Pool,
  runId: string,
): Promise<{ agent: string; task: string; feedback: string | null }> {
  const { rows } = await pool.query(
    "SELECT agent_name AS agent, task, feedback FROM run WHERE id = $1",
    [runId],
  );
  if (!rows[0]) throw new RunNotFound();
  return rows[0];
}

/**
 * For runners. The tasks whose work is part of the session's code after `step`, newest first. With
 * `since`, only those that this run had not started from.
 */
export async function readJoined(
  pool: Pool,
  step: string | null,
  since: string | null = null,
): Promise<{ agent: string; task: string }[]> {
  const { rows } = await pool.query<{ agent: string; task: string }>(
    `WITH RECURSIVE base AS (SELECT (SELECT base_step FROM run WHERE id = $2::uuid) AS id),
     part AS (
       SELECT s.id, s.previous, s.run_id, 1 AS n FROM code_step s, base WHERE s.id = $1 AND s.id IS DISTINCT FROM base.id
       UNION ALL SELECT s.id, s.previous, s.run_id, n + 1 FROM code_step s JOIN part ON s.id = part.previous, base
       WHERE s.id IS DISTINCT FROM base.id)
     SELECT r.agent_name AS agent, r.task FROM part JOIN run r ON r.id = part.run_id ORDER BY n LIMIT 20`,
    [step, since],
  );
  return rows;
}

/** For runners. Why approved work did not join, if that is the last thing that happened to it. */
export async function readSetback(
  pool: Pool,
  runId: string,
): Promise<{ result: "conflict" | "checks"; output: string } | null> {
  const { rows } = await pool.query(
    "SELECT status AS result, output FROM merge WHERE run_id = $1 ORDER BY request_seq DESC LIMIT 1",
    [runId],
  );
  return rows[0]?.result === "conflict" || rows[0]?.result === "checks"
    ? rows[0]
    : null;
}

/** All of a session's code once this run's work had joined, as a Git patch, for someone in its workspace. */
export async function readCode(
  pool: Pool,
  personId: string,
  sessionId: string,
  runId: string,
): Promise<Buffer> {
  const { rows } = await pool.query<{ patch: Buffer }>(
    `SELECT patch FROM code_step c JOIN session s ON s.id = c.session_id
     JOIN member m ON m.workspace_id = s.workspace_id AND m.person_id = $1
     WHERE s.id = $2 AND c.run_id = $3`,
    [personId, sessionId, runId],
  );
  if (!rows[0]) throw new RunNotFound();
  return rows[0].patch;
}
