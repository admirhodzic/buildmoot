import { setTimeout as sleep } from "node:timers/promises";
import type { Cursor, PresentPerson } from "@buildmoot/shared";
import pg from "pg";
import type { Pool } from "./index.ts";

/** A backend that crashed cannot say who left, so connections count only while they are renewed. */
const ABSENT = "last_seen_at < now() - interval '45 seconds'";

/** Says that a member has a session open. Must be repeated to stay present. Does nothing for others. */
export async function markPresent(
  pool: Pool,
  personId: string,
  sessionId: string,
  connectionId: string,
): Promise<void> {
  await pool.query(`DELETE FROM presence WHERE ${ABSENT}`);
  await pool.query(
    `INSERT INTO presence (connection_id, session_id, person_id)
     SELECT $3, s.id, m.person_id FROM session s JOIN member m USING (workspace_id)
     WHERE s.id = $2 AND m.person_id = $1
     ON CONFLICT (connection_id) DO UPDATE SET last_seen_at = now()`,
    [personId, sessionId, connectionId],
  );
}

export async function markAbsent(
  pool: Pool,
  connectionId: string,
): Promise<void> {
  await pool.query("DELETE FROM presence WHERE connection_id = $1", [
    connectionId,
  ]);
}

/** Everyone who has the session open, once each. Only for people who may read the session. */
export async function listPresent(
  pool: Pool,
  sessionId: string,
): Promise<PresentPerson[]> {
  const { rows } = await pool.query<PresentPerson>(
    `SELECT p.id, p.login FROM session s JOIN member m USING (workspace_id) JOIN person p ON p.id = m.person_id
     WHERE s.id = $1 AND EXISTS (
       SELECT FROM presence WHERE session_id = s.id AND person_id = p.id AND NOT (${ABSENT}))
     ORDER BY p.login, p.id`,
    [sessionId],
  );
  return rows;
}

/** Someone typed in a text, or only moved their cursor in it. */
export interface FileNews {
  fileId: string;
  cursor?: Cursor;
}
export async function sendCursor(
  pool: Pool,
  fileId: string,
  cursor: Cursor,
): Promise<void> {
  await pool.query("SELECT pg_notify('file', $1)", [
    JSON.stringify({ fileId, cursor }),
  ]);
}

/**
 * Calls `wake` with a session's id whenever it has something new, whichever process caused it, and
 * `onFile` with what happened to a text that people edit together. After a lost connection it calls
 * both with null, because anything may have happened. Returns a way to stop.
 */
export function watchSessions(
  pool: Pool,
  wake: (sessionId: string | null) => void,
  onFile: (news: FileNews | null) => void,
  onError: (error: unknown) => void,
): () => Promise<void> {
  const over = new AbortController();
  let client: pg.Client | undefined;
  const watch = async () => {
    while (!over.signal.aborted) {
      // Not from the pool, because this connection is kept.
      client = new pg.Client({
        ...pool.options,
        password: pool.options.password, // the pool hides it from copies
        keepAlive: true,
      });
      client.on("notification", ({ channel, payload }) => {
        if (channel === "file") onFile(JSON.parse(payload!));
        else wake(payload ?? null);
      });
      const lost = new Promise<void>((resolve) => {
        client!.on("end", resolve);
        client!.on("error", (error) => {
          if (!over.signal.aborted) onError(error);
          resolve();
        });
      });
      try {
        await client.connect();
        await client.query("LISTEN session; LISTEN file");
        wake(null);
        onFile(null);
        await lost;
      } catch (error) {
        if (!over.signal.aborted) onError(error);
      }
      await client.end().catch(() => {});
      await sleep(1000, undefined, { signal: over.signal }).catch(() => {});
    }
  };
  const watching = watch();
  return async () => {
    over.abort();
    await client?.end().catch(() => {});
    await watching;
  };
}
