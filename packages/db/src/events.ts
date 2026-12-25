import type {
  Actor,
  EventPayloads,
  EventType,
  FileRef,
  SessionDetails,
  SessionEvent,
  SessionSummary,
} from "@buildmoot/shared";
import { checkFiles } from "./files.ts";
import { transaction, type Pool, type Transaction } from "./index.ts";

/** The session does not exist, or the person is not in its workspace. Callers cannot tell which. */
export class SessionNotFound extends Error {}
export class SessionExists extends Error {}
/** The key was already used in this session for something else. */
export class KeyReused extends Error {}

/** True when person $2 belongs to the workspace of session `s`. */
const IS_MEMBER =
  "EXISTS (SELECT FROM member m WHERE m.workspace_id = s.workspace_id AND m.person_id = $2)";

export interface Command {
  sessionId: string;
  /** Chosen by the sender, and sent again unchanged when it retries. */
  key: string;
  /** A person must be in the session's workspace. Agents and the system are trusted callers. */
  actor: Actor;
  /** What was asked. A repeat must ask for the same thing. */
  name: string;
  input: object;
}

export interface CommandContext {
  /** For updating current state. Saved together with the events, or not at all. */
  client: Transaction;
  /** Adds an event and returns its number. */
  append<T extends EventType>(
    type: T,
    payload: EventPayloads[T],
    causedBy?: number,
    /** Whose act it is, if not the one of whoever sent the command. */
    by?: Actor,
  ): Promise<number>;
}

/**
 * Runs a command once. A repeat with the same key returns the first result and has no other effect.
 * A command that throws saves nothing, so it can be tried again with the same key.
 *
 * Other writers to the session wait until `work` ends, so it must only use the database.
 */
export function runCommand<R extends object>(
  pool: Pool,
  command: Command,
  work: (context: CommandContext) => Promise<R>,
): Promise<R> {
  return transaction(pool, (client) => runLocked(client, command, work));
}

async function runLocked<R extends object>(
  client: Transaction,
  { sessionId, key, actor, name, input }: Command,
  work: (context: CommandContext) => Promise<R>,
): Promise<R> {
  const session = await client.query<{ last_seq: number }>(
    `SELECT last_seq FROM session s WHERE id = $1 AND ($2::uuid IS NULL OR ${IS_MEMBER}) FOR UPDATE`,
    [sessionId, actor.type === "person" ? actor.id : null],
  );
  if (!session.rows[0]) throw new SessionNotFound();
  let seq = session.rows[0].last_seq;

  const request = toJson({ name, actor, input });
  const earlier = await client.query<{ same: boolean; result: R }>(
    "SELECT request = $3::jsonb AS same, result FROM command WHERE session_id = $1 AND key = $2",
    [sessionId, key, request],
  );
  if (earlier.rows[0]) {
    if (!earlier.rows[0].same) throw new KeyReused();
    return earlier.rows[0].result;
  }

  const result = await work({
    client,
    async append(type, payload, causedBy, by = actor) {
      const next = ++seq;
      await client.query(
        `INSERT INTO event (session_id, seq, actor_type, actor_id, type, payload, caused_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          sessionId,
          next,
          by.type,
          by.id,
          type,
          toJson(payload),
          causedBy ?? null,
        ],
      );
      return next;
    },
  });
  await client.query("UPDATE session SET last_seq = $2 WHERE id = $1", [
    sessionId,
    seq,
  ]);
  await client.query(
    "INSERT INTO command (session_id, key, request, result) VALUES ($1, $2, $3, $4)",
    [sessionId, key, request, toJson(result)],
  );
  return result;
}

export type Request = Pick<Command, "sessionId" | "key" | "actor">;

/** The sender picks the session's id, so a repeated request cannot create a second session. */
export function createSession(
  pool: Pool,
  request: Request,
  workspaceId: string,
  goal: string,
  /** Its people want documents or answers, and no code. */
  withoutRepository = false,
): Promise<{ seq: number }> {
  return transaction(pool, async (client) => {
    const { sessionId, actor } = request;
    const { rowCount } = await client.query(
      `INSERT INTO session (id, workspace_id, goal, without_repository)
       SELECT $1, workspace_id, $4, $5 FROM member WHERE person_id = $2 AND workspace_id = $3
       ON CONFLICT DO NOTHING`,
      [sessionId, actor.id, workspaceId, clean(goal), withoutRepository],
    );
    const choice = withoutRepository && { withoutRepository };
    const command = {
      ...request,
      name: "createSession",
      input: { workspaceId, goal, ...choice },
    };
    return runLocked(client, command, async ({ append }) => {
      if (!rowCount) throw new SessionExists();
      return { seq: await append("session.created", { goal, ...choice }) };
    });
  });
}

export function postMessage(
  pool: Pool,
  request: Request,
  text: string,
  files: FileRef[] = [],
): Promise<{ seq: number }> {
  const input = { text, ...(files.length && { files }) };
  const command = { ...request, name: "postMessage", input };
  return runCommand(pool, command, async ({ client, append }) => {
    await checkFiles(client, request.sessionId, files);
    return { seq: await append("message.posted", input) };
  });
}

/** The goal of session `s`. A chat begins without one, and then its first message says what it is about. */
export const NAME = `CASE WHEN btrim(s.goal, E' \\n\\r\\t') <> '' THEN s.goal ELSE coalesce(
  (SELECT coalesce(payload->>'text', payload->>'task') FROM event
   WHERE session_id = s.id AND type IN ('message.posted', 'run.requested') ORDER BY seq LIMIT 1), '') END`;

/** How many tasks of session `s` have a newest run like this. */
const countTasks = (
  condition: string,
) => `(SELECT count(*)::int FROM task t JOIN LATERAL (
  SELECT status, combined FROM run WHERE task_id = t.id ORDER BY request_seq DESC LIMIT 1) r ON ${condition}
  WHERE t.session_id = s.id)`;

/** The newest sessions of a workspace. Empty for anyone who is not a member. */
export async function listSessions(
  pool: Pool,
  personId: string,
  workspaceId: string,
): Promise<SessionSummary[]> {
  const { rows } = await pool.query(
    `SELECT id, ${NAME} AS name, created_at,
       (SELECT created_at FROM event WHERE session_id = s.id AND seq = s.last_seq) AS changed_at,
       (SELECT count(*)::int FROM task WHERE session_id = s.id) AS tasks,
       ${countTasks("r.status = 'done' AND r.combined")} AS done,
       ${countTasks("r.status = 'done' AND NOT r.combined")} AS waiting,
       (SELECT count(*)::int FROM run WHERE session_id = s.id AND status IN ('queued', 'running')) AS active
     FROM session s WHERE workspace_id = $1 AND ${IS_MEMBER} ORDER BY changed_at DESC, id LIMIT 100`,
    [workspaceId, personId],
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    createdAt: r.created_at.toISOString(),
    changedAt: (r.changed_at ?? r.created_at).toISOString(),
    ...{ tasks: r.tasks, done: r.done, waiting: r.waiting, active: r.active },
  }));
}

export async function readSession(
  pool: Pool,
  personId: string,
  sessionId: string,
): Promise<SessionDetails> {
  const { rows } = await pool.query(
    `SELECT s.id, s.goal, s.created_at, json_build_object('id', w.id, 'name', w.name, 'role', me.role) AS workspace,
       (SELECT json_object_agg(p.id, p.login) FROM person p WHERE
          p.id IN (SELECT person_id FROM member WHERE workspace_id = w.id) OR
          p.id IN (SELECT responsible_id FROM task WHERE session_id = s.id) OR
          p.id::text IN (SELECT actor_id FROM event WHERE session_id = s.id AND actor_type = 'person')) AS people,
       (SELECT json_agg(person_id) FROM member WHERE workspace_id = w.id) AS members,
       (SELECT json_agg(json_build_object('id', a.id, 'name', a.name, 'provider', a.provider) ORDER BY a.created_at, a.id)
        FROM agent a WHERE a.workspace_id = w.id) AS agents,
       (SELECT project_id FROM run WHERE session_id = s.id ORDER BY request_seq DESC LIMIT 1) AS project_id,
       coalesce((SELECT without_repository FROM run WHERE session_id = s.id ORDER BY request_seq DESC LIMIT 1),
         s.without_repository) AS without_repository
     FROM session s JOIN workspace w ON w.id = s.workspace_id
     JOIN member me ON me.workspace_id = w.id AND me.person_id = $2
     WHERE s.id = $1`,
    [sessionId, personId],
  );
  const session = rows[0];
  if (!session) throw new SessionNotFound();
  return {
    id: session.id,
    goal: session.goal,
    createdAt: session.created_at.toISOString(),
    workspace: session.workspace,
    people: session.people,
    members: session.members,
    agents: session.agents,
    projectId: session.project_id,
    withoutRepository: session.without_repository,
  };
}

/** Events after number `after`, oldest first. Ask again from the last one received until none are left. */
export async function readEvents(
  pool: Pool,
  personId: string,
  sessionId: string,
  after = 0,
  limit = 500,
): Promise<SessionEvent[]> {
  const { rows } = await pool.query(
    `SELECT e.* FROM session s
     LEFT JOIN LATERAL (
       SELECT * FROM event WHERE session_id = s.id AND seq > $3 ORDER BY seq LIMIT $4
     ) e ON true
     WHERE s.id = $1 AND ${IS_MEMBER} ORDER BY e.seq`,
    [sessionId, personId, after, limit],
  );
  if (!rows[0]) throw new SessionNotFound();
  if (rows[0].seq === null) return []; // the session is there, but nothing is new
  return rows.map((r) => ({
    seq: r.seq,
    actor: { type: r.actor_type, id: r.actor_id },
    type: r.type,
    payload: r.payload,
    causedBy: r.caused_by,
    createdAt: r.created_at.toISOString(),
  }));
}

/** PostgreSQL cannot store NUL characters or broken Unicode, and command output can contain both. */
export const clean = (text: string) =>
  text.toWellFormed().replaceAll("\0", "\uFFFD");
const toJson = (value: object) =>
  JSON.stringify(value, (_key, v: unknown) =>
    typeof v === "string" ? clean(v) : v,
  );
