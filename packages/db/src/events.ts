import type {
  Actor,
  EventPayloads,
  EventType,
  FileRef,
  SessionDetails,
  SessionEvent,
  SessionSummary,
  Role,
} from "@buildmoot/shared";
import { hasRole, shortName } from "@buildmoot/shared";
import { checkFiles } from "./files.ts";
import { transaction, type Pool, type Transaction } from "./index.ts";
import { checkRole, NotAllowed, roleIn } from "./roles.ts";
import type { Vault } from "./spending.ts";

/** The session does not exist, or the person is not in its workspace. Callers cannot tell which. */
export class SessionNotFound extends Error {}
export class SessionExists extends Error {}
/** Why this session cannot be deleted now, in words for people. */
export class CannotDelete extends Error {}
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
  /** The role that a person needs for this. Most things are for editors. */
  needs?: Role;
  /** What was asked. A repeat must ask for the same thing. */
  name: string;
  input: object;
}

export interface CommandContext {
  /** For updating current state. Saved together with the events, or not at all. */
  client: Transaction;
  /** What the person may do. Null for agents and the system. */
  role: Role | null;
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
  { sessionId, key, actor, name, input, needs = "editor" }: Command,
  work: (context: CommandContext) => Promise<R>,
): Promise<R> {
  const session = await client.query<{ last_seq: number }>(
    "SELECT last_seq FROM session WHERE id = $1 FOR UPDATE",
    [sessionId],
  );
  if (!session.rows[0]) throw new SessionNotFound();
  // Only now, because the role can change while this waits for the lock.
  const isPerson = actor.type === "person";
  const role = isPerson ? await roleIn(client, actor.id, sessionId) : null;
  if (isPerson && !role) throw new SessionNotFound();
  if (role) checkRole(role, needs);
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
    ...{ client, role },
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
  const needs = "viewer" as const;
  const command = { ...request, name: "postMessage", input, needs };
  return runCommand(pool, command, async ({ client, append }) => {
    await checkFiles(client, request.sessionId, files);
    return { seq: await append("message.posted", input) };
  });
}

/**
 * Deletes a session with everything in it, for good. Its workspace's admins can do that, and
 * whoever started it. What is on GitHub stays there.
 */
export function deleteSession(
  pool: Pool,
  personId: string,
  sessionId: string,
): Promise<void> {
  return transaction(pool, async (client) => {
    // Nothing new can start in the session while its row is locked.
    const { rows } = await client.query<{ role: Role; started: boolean }>(
      `SELECT (SELECT role FROM member m WHERE m.workspace_id = s.workspace_id AND m.person_id = $2) AS role,
         EXISTS (SELECT FROM event WHERE session_id = s.id AND seq = 1 AND actor_id = $2::text) AS started
       FROM session s WHERE id = $1 AND ${IS_MEMBER} FOR UPDATE`,
      [sessionId, personId],
    );
    if (!rows[0]) throw new SessionNotFound();
    const { role, started } = rows[0];
    checkRole(role, "editor");
    if (!started && !hasRole(role, "admin"))
      throw new NotAllowed(
        "admin",
        "Only the person who started this session and the workspace's admins can delete it.",
      );
    const { rowCount } = await client.query(
      `SELECT FROM run WHERE session_id = $1 AND status IN ('queued', 'running')
       UNION ALL SELECT FROM merge WHERE session_id = $1 AND status IN ('queued', 'running')
       UNION ALL SELECT FROM publication WHERE session_id = $1 AND status IN ('queued', 'running')`,
      [sessionId],
    );
    if (rowCount)
      throw new CannotDelete(
        "Something in this session is still at work. Stop it or wait for it, and then delete the session.",
      );
    // People type in a text without the session's lock.
    await client.query("SELECT FROM file WHERE session_id = $1 FOR UPDATE", [
      sessionId,
    ]);
    // In one statement, because these tables point at each other. The events go with the session.
    await client.query(
      `WITH files AS (SELECT id FROM file WHERE session_id = $1),
         runs AS (SELECT id FROM run WHERE session_id = $1),
         a AS (DELETE FROM file_update WHERE file_id IN (SELECT id FROM files)),
         b AS (DELETE FROM file_comment WHERE file_id IN (SELECT id FROM files)),
         c AS (DELETE FROM file_version WHERE file_id IN (SELECT id FROM files)),
         d AS (DELETE FROM file WHERE session_id = $1),
         e AS (DELETE FROM finding WHERE review_id IN (SELECT id FROM runs)),
         f AS (DELETE FROM merge WHERE session_id = $1),
         g AS (DELETE FROM publication WHERE session_id = $1),
         h AS (DELETE FROM session_code WHERE session_id = $1),
         i AS (DELETE FROM code_step WHERE session_id = $1),
         j AS (DELETE FROM run_changes WHERE run_id IN (SELECT id FROM runs)),
         k AS (DELETE FROM run WHERE session_id = $1),
         l AS (DELETE FROM task WHERE session_id = $1),
         m AS (DELETE FROM presence WHERE session_id = $1),
         n AS (DELETE FROM command WHERE session_id = $1)
       DELETE FROM session WHERE id = $1`,
      [sessionId],
    );
    // Pages that have it open then notice that it is gone.
    await client.query("SELECT pg_notify('session', $1)", [sessionId]);
  });
}

/** The goal of session `s`. A chat begins without one, and then its first message says what it is about. */
export const NAME = `CASE WHEN btrim(s.goal, E' \\n\\r\\t') <> '' THEN s.goal ELSE coalesce(
  (SELECT coalesce(payload->>'text', payload->>'task') FROM event
   WHERE session_id = s.id AND type IN ('message.posted', 'run.requested') ORDER BY seq LIMIT 1), '') END`;

/** After this many messages without a clear topic, a session keeps the name that its text gives it. */
const TRIES = 5;

/** What a session without a short name is about, and the keys of its workspace. Null if it needs no name. */
export async function readUnnamed(
  pool: Pool,
  vault: Vault,
  sessionId: string,
): Promise<{ text: string; keys: Record<string, string> } | null> {
  const { rows } = await pool.query<{
    goal: string;
    workspace_id: string;
    said: string[];
    keys: { provider: string; encrypted: string }[];
  }>(
    `SELECT s.goal, s.workspace_id,
       ARRAY(SELECT coalesce(payload->>'text', payload->>'task') FROM event
         WHERE session_id = s.id AND type IN ('message.posted', 'run.requested') AND actor_type = 'person'
         ORDER BY seq LIMIT ${TRIES + 1}) AS said,
       (SELECT coalesce(json_agg(json_build_object('provider', provider, 'encrypted', encode(encrypted, 'base64'))), '[]')
        FROM provider_key WHERE workspace_id = s.workspace_id) AS keys
     FROM session s WHERE s.id = $1 AND s.name IS NULL`,
    [sessionId],
  );
  const session = rows[0];
  if (!session || session.said.length > TRIES) return null;
  const { goal, said, workspace_id: workspaceId } = session;
  const text = (goal.trim() ? [goal] : said).join("\n\n").trim();
  if (!text) return null;
  const keys = session.keys.map(({ provider, encrypted }) => [
    provider,
    vault.open(workspaceId, provider, Buffer.from(encrypted, "base64")),
  ]);
  return { text: text.slice(0, 4000), keys: Object.fromEntries(keys) };
}

/** Gives a session its short name, unless it has one. */
export function nameSession(
  pool: Pool,
  sessionId: string,
  name: string,
): Promise<object> {
  const actor = { type: "system", id: "buildmoot" } as const;
  const command = { sessionId, key: "name", actor, name: "nameSession" };
  return runCommand(
    pool,
    { ...command, input: {} },
    async ({ client, append }) => {
      const { rowCount } = await client.query(
        "UPDATE session SET name = $2 WHERE id = $1 AND name IS NULL",
        [sessionId, clean(name)],
      );
      if (rowCount) await append("session.named", { name });
      return {};
    },
  );
}

/** Gives a session the name that a person chose. It then keeps it until someone chooses another. */
export function renameSession(
  pool: Pool,
  target: { sessionId: string; key: string; actor: Actor },
  newName: string,
): Promise<object> {
  const name = clean(newName).trim();
  const command = { ...target, name: "renameSession", input: { name } };
  return runCommand(pool, command, async ({ client, append }) => {
    const { rowCount } = await client.query(
      "UPDATE session SET name = $2 WHERE id = $1 AND name IS DISTINCT FROM $2",
      [target.sessionId, name],
    );
    if (rowCount) await append("session.named", { name });
    return {};
  });
}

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
    `SELECT id, s.name, ${NAME} AS text, created_at,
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
    name: r.name ?? shortName(r.text),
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
       (SELECT coalesce(json_agg(person_id), '[]') FROM member WHERE workspace_id = w.id AND role <> 'viewer') AS editors,
       (SELECT json_agg(json_build_object('id', a.id, 'name', a.name, 'provider', a.provider,
          'isPaused', a.paused, 'isReadOnly', a.read_only) ORDER BY a.created_at, a.id)
        FROM agent a WHERE a.workspace_id = w.id AND a.removed_at IS NULL) AS agents,
       (SELECT json_object_agg(a.id, a.name) FROM agent a WHERE a.workspace_id = w.id AND a.removed_at IS NOT NULL) AS former_agents,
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
    editors: session.editors,
    agents: session.agents ?? [],
    formerAgents: session.former_agents ?? {},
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
