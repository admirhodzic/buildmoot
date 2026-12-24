import type { Actor, EventPayloads } from "@buildmoot/shared";
import { runCommand, type Request } from "./events.ts";
import type { Pool } from "./index.ts";
import type { Repository } from "./projects.ts";
import { RunNotFound } from "./runs.ts";

/** These changes cannot go to GitHub now. The message is for people. */
export class CannotPublish extends Error {}
/** The attempt is over, or it belongs to another runner. */
export class PublicationEnded extends Error {}

const SYSTEM: Actor = { type: "system", id: "buildmoot" };

/**
 * A person approves the changes of a run for a pull request. Only the newest finished run counts,
 * because its changes include the earlier ones. They cannot change any more after the approval.
 */
export function requestPullRequest(
  pool: Pool,
  request: Request,
  runId: string,
  title: string,
  sessionUrl: string,
): Promise<object> {
  const command = {
    ...request,
    name: "requestPullRequest",
    input: { runId, title },
  };
  return runCommand(pool, command, async ({ client, append }) => {
    const { rows } = await client.query<{
      ready: boolean;
      connected: boolean;
      newer: boolean;
      busy: boolean;
      published: boolean;
    }>(
      `SELECT r.status = 'done' AND r.commit_sha IS NOT NULL
           AND EXISTS (SELECT FROM run_changes WHERE run_id = r.id AND length(patch) > 0) AS ready,
         r.project_id IS NOT NULL AS connected,
         EXISTS (SELECT FROM run n WHERE n.session_id = r.session_id AND n.project_id = r.project_id
           AND n.status = 'done' AND n.request_seq > r.request_seq) AS newer,
         EXISTS (SELECT FROM publication p WHERE p.session_id = r.session_id
           AND p.status IN ('queued', 'running')) AS busy,
         EXISTS (SELECT FROM publication p WHERE p.run_id = r.id AND p.status = 'done') AS published
       FROM run r WHERE r.id = $1 AND r.session_id = $2`,
      [runId, request.sessionId],
    );
    const run = rows[0];
    if (!run) throw new RunNotFound();
    if (run.published)
      throw new CannotPublish("These changes are already on GitHub");
    if (run.busy)
      throw new CannotPublish("A pull request is already being prepared");
    if (!run.connected)
      throw new CannotPublish("This repository is no longer connected");
    if (!run.ready)
      throw new CannotPublish("This run has no finished changes to publish");
    if (run.newer)
      throw new CannotPublish(
        "Claude has finished newer changes. Review those instead.",
      );
    const seq = await append("pull_request.requested", { runId, title });
    await client.query(
      `INSERT INTO publication (session_id, run_id, title, session_url, approved_by, request_seq)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [request.sessionId, runId, title, sessionUrl, request.actor.id, seq],
    );
    return {};
  });
}

export interface PublicationJob extends Repository {
  id: string;
  sessionId: string;
  runId: string;
  requestSeq: number;
  title: string;
  sessionUrl: string;
  /** The name of the person who approved the changes. */
  approvedBy: string;
  /** The names of everyone who did something in the session. */
  participants: string[];
  /** Where the code started, and what was changed since. */
  commit: string;
  patch: Buffer;
}

/** For runners. Takes the oldest waiting pull request, or returns null. Two runners never get the same one. */
export async function claimPublication(
  pool: Pool,
  runnerId: string,
): Promise<PublicationJob | null> {
  const { rows } = await pool.query<PublicationJob>(
    `UPDATE publication u SET status = 'running', runner_id = $1, started_at = now()
     FROM run r JOIN project p ON p.id = r.project_id JOIN run_changes c ON c.run_id = r.id
     WHERE r.id = u.run_id AND u.id = (
       SELECT q.id FROM publication q JOIN run ON run.id = q.run_id
       WHERE q.status = 'queued' AND run.project_id IS NOT NULL
       ORDER BY q.created_at LIMIT 1 FOR UPDATE OF q SKIP LOCKED)
     RETURNING u.id, u.session_id AS "sessionId", u.run_id AS "runId", u.request_seq AS "requestSeq",
       u.title, u.session_url AS "sessionUrl", r.commit_sha AS commit, c.patch,
       (SELECT login FROM person WHERE id = u.approved_by) AS "approvedBy",
       (SELECT array_agg(login ORDER BY login) FROM person WHERE id::text IN (
         SELECT actor_id FROM event e WHERE e.session_id = u.session_id AND e.actor_type = 'person'
           AND e.seq <= u.request_seq)) AS participants,
       p.github_id::float8 AS "githubId", p.installation_id::float8 AS "installationId",
       p.full_name AS "fullName", p.default_branch AS "defaultBranch"`,
    [runnerId],
  );
  return rows[0] ?? null;
}

export type PublicationResult =
  Omit<EventPayloads["pull_request.opened"], "runId"> | { problem: string };

/** For runners. Safe to repeat. */
export async function finishPublication(
  pool: Pool,
  runnerId: string,
  job: Pick<PublicationJob, "id" | "sessionId" | "runId" | "requestSeq">,
  result: PublicationResult,
): Promise<void> {
  await end(pool, job, "finish", result, "runner_id = $3", [runnerId]);
}

const ABANDONED = `(status = 'queued' AND (SELECT project_id FROM run WHERE run.id = run_id) IS NULL
  OR status = 'running' AND (started_at < now() - interval '15 minutes' OR NOT EXISTS (
    SELECT FROM runner WHERE runner.id = runner_id AND last_seen_at > now() - interval '1 minute')))`;

/** Ends attempts that nobody is working on any more, so that people can try again. */
export async function failAbandonedPublications(pool: Pool): Promise<void> {
  const { rows } = await pool.query(
    `SELECT id, session_id AS "sessionId", run_id AS "runId", request_seq AS "requestSeq", status
     FROM publication WHERE ${ABANDONED}`,
  );
  for (const job of rows) {
    const problem =
      job.status === "queued"
        ? "The repository was disconnected before this started."
        : "The runner stopped while it was preparing the pull request. You can try again.";
    await end(pool, job, "abandoned", { problem }, ABANDONED, []).catch(
      (error: unknown) => {
        if (!(error instanceof PublicationEnded)) throw error;
      },
    );
  }
}

async function end(
  pool: Pool,
  job: Pick<PublicationJob, "id" | "sessionId" | "runId" | "requestSeq">,
  step: string,
  result: PublicationResult,
  condition: string,
  values: unknown[],
) {
  const { id, sessionId, runId, requestSeq } = job;
  const command = {
    ...{ sessionId, key: `publication:${id}:${step}`, actor: SYSTEM },
    ...{ name: "endPublication", input: {} },
  };
  await runCommand(pool, command, async ({ client, append }) => {
    const status = "problem" in result ? "failed" : "done";
    const { rowCount } = await client.query(
      `UPDATE publication SET status = $2
       WHERE id = $1 AND status IN ('queued', 'running') AND ${condition}`,
      [id, status, ...values],
    );
    if (!rowCount) throw new PublicationEnded();
    if ("problem" in result)
      await append("pull_request.failed", { runId, ...result }, requestSeq);
    else await append("pull_request.opened", { runId, ...result }, requestSeq);
    return {};
  });
}
