import type { Finding } from "@buildmoot/shared";
import {
  clean,
  runCommand,
  type CommandContext,
  type Request,
} from "./events.ts";
import type { Pool } from "./index.ts";
import { findWork, type Work } from "./merges.ts";
import { addRun, RunNotFound } from "./runs.ts";
import { TaskProblem } from "./tasks.ts";

/**
 * Asks an agent to look at finished work. One that only reads is there for this, so it comes first.
 * Then one with another provider's model does it, if the workspace has a key for that. Otherwise the
 * same agent does, in a new run that knows nothing of the first.
 */
export async function addReview(
  context: CommandContext,
  request: Omit<Request, "key">,
  runId: string,
  { projectId, title, doneBy, provider }: Work,
  causedBy?: number,
): Promise<{ runId: string }> {
  const { rows } = await context.client.query<{ id: string }>(
    `SELECT a.id FROM agent a JOIN provider_key k USING (workspace_id, provider)
     JOIN session s USING (workspace_id) WHERE s.id = $1 AND a.removed_at IS NULL AND NOT a.paused
     ORDER BY NOT a.read_only, a.provider = $2, a.id <> $3, a.created_at, a.id LIMIT 1`,
    [request.sessionId, provider, doneBy],
  );
  return addRun(context, request, {
    ...{ projectId, agentId: rows[0]?.id ?? doneBy, taskId: null },
    withoutRepository: false,
    ...{ task: `Review “${title}”`, retryOf: null, reviews: runId, causedBy },
  });
}

/** A person asks for a review, for example because the session's code has changed since the last one. */
export function requestReview(
  pool: Pool,
  request: Request,
  runId: string,
): Promise<{ runId: string }> {
  const command = { ...request, name: "requestReview", input: { runId } };
  return runCommand(pool, command, async (context) => {
    const work = await findWork(context.client, request.sessionId, runId);
    if (!work.hasChanges)
      throw new TaskProblem("This work changed nothing, so there is no code.");
    return addReview(context, request, runId, work);
  });
}

export async function saveFindings(
  { client }: CommandContext,
  reviewId: string,
  findings: Finding[],
): Promise<Finding[]> {
  const list = findings.map((f) => ({
    ...f,
    file: clean(f.file),
    text: clean(f.text),
  }));
  await client.query(
    `INSERT INTO finding (id, review_id, position, file, line, text)
     SELECT f.id, $1, f.position, f.file, f.line, f.text
     FROM jsonb_to_recordset($2) AS f(id uuid, position integer, file text, line integer, text text)`,
    [reviewId, JSON.stringify(list.map((f, position) => ({ ...f, position })))],
  );
  return list;
}

/** A person decides that nobody has to do anything about a finding. */
export function dismissFinding(
  pool: Pool,
  request: Request,
  findingId: string,
): Promise<object> {
  const command = { ...request, name: "dismissFinding", input: { findingId } };
  return runCommand(pool, command, async ({ client, append }) => {
    const { rows } = await client.query<{ review_id: string; status: string }>(
      `SELECT review_id, f.status FROM finding f JOIN run r ON r.id = review_id
       WHERE f.id = $1 AND r.session_id = $2 FOR UPDATE OF f`,
      [findingId, request.sessionId],
    );
    if (!rows[0]) throw new RunNotFound();
    const { review_id: runId, status } = rows[0];
    if (status === "sent")
      throw new TaskProblem("Someone has already sent this to the agent.");
    if (status === "dismissed") return {};
    await client.query(
      "UPDATE finding SET status = 'dismissed' WHERE id = $1",
      [findingId],
    );
    await append("finding.dismissed", { runId, findingId });
    return {};
  });
}
