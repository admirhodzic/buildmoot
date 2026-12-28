import { readdir, readFile } from "node:fs/promises";
import pg from "pg";

export * from "./agents.ts";
export * from "./events.ts";
export * from "./files.ts";
export * from "./live.ts";
export * from "./merges.ts";
export * from "./models.ts";
export * from "./people.ts";
export * from "./projects.ts";
export * from "./publications.ts";
export * from "./reviews.ts";
export * from "./roles.ts";
export * from "./runs.ts";
export * from "./spending.ts";
export * from "./tasks.ts";
export type Pool = pg.Pool;
export type Transaction = pg.PoolClient;

const MIGRATIONS = new URL("../migrations/", import.meta.url);

/** Uses DATABASE_URL or the standard PG* variables, and falls back to the database in compose.yaml. */
export function createPool(database?: string): Pool {
  const { env } = process;
  const pool = new pg.Pool({
    // Also limits how long a query waits for a free connection at a busy moment.
    connectionTimeoutMillis: 10_000,
    ...(env.DATABASE_URL
      ? { connectionString: env.DATABASE_URL }
      : {
          host: env.PGHOST ?? "127.0.0.1",
          port: Number(env.PGPORT ?? 5439),
          user: env.PGUSER ?? "buildmoot",
          password: env.PGPASSWORD ?? "buildmoot",
          database: database ?? env.PGDATABASE ?? "buildmoot",
        }),
  });
  // An idle connection that drops is replaced on the next query. Without a listener it would end the process.
  pool.on("error", () => {});
  return pool;
}

/** Saves everything `work` does, or nothing if it throws. */
export async function transaction<T>(
  pool: Pool,
  work: (client: Transaction) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    client.release();
    return result;
  } catch (error) {
    client.release(true); // closing the connection rolls the transaction back
    throw error;
  }
}

/** Runs each new migration once, in name order. Safe to call from several processes at the same time. */
export async function migrate(
  pool: Pool,
  folder: URL = MIGRATIONS,
): Promise<string[]> {
  const names = (await readdir(folder))
    .filter((n) => n.endsWith(".sql"))
    .sort();
  return transaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(7203451)");
    await client.query(
      "CREATE TABLE IF NOT EXISTS migration (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const { rows } = await client.query<{ name: string }>(
      "SELECT name FROM migration",
    );
    const done = new Set(rows.map((r) => r.name));
    const applied = names.filter((name) => !done.has(name));
    for (const name of applied) {
      await client.query(await readFile(new URL(name, folder), "utf8"));
      await client.query("INSERT INTO migration (name) VALUES ($1)", [name]);
    }
    return applied;
  });
}
