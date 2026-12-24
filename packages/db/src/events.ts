import type {
  Actor,
  EventPayloads,
  EventType,
  SessionDetails,
  SessionEvent,
  SessionSummary,
} from "@buildmoot/shared";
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
    async append(type, payload, causedBy) {
      const next = ++seq;
      await client.query(
        `INSERT INTO event (session_id, seq, actor_type, actor_id, type, payload, caused_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          sessionId,
          next,
          actor.type,
          actor.id,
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
): Promise<{ seq: number }> {
  return transaction(pool, async (client) => {
    const { sessionId, actor } = request;
    const { rowCount } = await client.query(
      `INSERT INTO session (id, workspace_id, goal)
       SELECT $1, workspace_id, $4 FROM member WHERE person_id = $2 AND workspace_id = $3
       ON CONFLICT DO NOTHING`,
      [sessionId, actor.id, workspaceId, clean(goal)],
    );
    const command = {
      ...request,
      name: "createSession",
      input: { workspaceId, goal },
    };
    return runLocked(client, command, async ({ append }) => {
      if (!rowCount) throw new SessionExists();
      return { seq: await append("session.created", { goal }) };
    });
  });
}

export function postMessage(
  pool: Pool,
  request: Request,
  text: string,
): Promise<{ seq: number }> {
  const command = { ...request, name: "postMessage", input: { text } };
  return runCommand(pool, command, async ({ append }) => ({
    seq: await append("message.posted", { text }),
  }));
}

/** The newest sessions of a workspace. Empty for anyone who is not a member. */
export async function listSessions(
  pool: Pool,
  personId: string,
  workspaceId: string,
): Promise<SessionSummary[]> {
  const { rows } = await pool.query(
    `SELECT id, goal, created_at FROM session s
     WHERE workspace_id = $1 AND ${IS_MEMBER} ORDER BY created_at DESC, id LIMIT 100`,
    [workspaceId, personId],
  );
  return rows.map((r) => ({
    id: r.id,
    goal: r.goal,
    createdAt: r.created_at.toISOString(),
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
          p.id::text IN (SELECT actor_id FROM event WHERE session_id = s.id AND actor_type = 'person')) AS people,
       (SELECT project_id FROM run WHERE session_id = s.id ORDER BY request_seq DESC LIMIT 1) AS project_id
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
    projectId: session.project_id,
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
const clean = (text: string) => text.toWellFormed().replaceAll("\0", "\uFFFD");
const toJson = (value: object) =>
  JSON.stringify(value, (_key, v: unknown) =>
    typeof v === "string" ? clean(v) : v,
  );
