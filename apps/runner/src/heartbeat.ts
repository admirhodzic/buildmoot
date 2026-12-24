import type { Pool } from "@buildmoot/db";

/** Tells the backend that this runner is alive. */
export async function beat(pool: Pool, id: string): Promise<void> {
  await pool.query(
    "INSERT INTO runner (id) VALUES ($1) ON CONFLICT (id) DO UPDATE SET last_seen_at = now()",
    [id],
  );
  // Runners that crashed never sign off.
  await pool.query(
    "DELETE FROM runner WHERE last_seen_at < now() - interval '1 day'",
  );
}

export async function signOff(pool: Pool, id: string): Promise<void> {
  await pool.query("DELETE FROM runner WHERE id = $1", [id]);
}
