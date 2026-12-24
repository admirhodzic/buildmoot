// Backs up the development database to backups/. With --test, also restores the
// backup into a temporary database and compares every table's row count.
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, rmSync } from "node:fs";

function inDatabase(args, options = {}) {
  const r = spawnSync(
    "docker",
    ["compose", "exec", "-T", "database", ...args],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
    },
  );
  if (r.status !== 0)
    throw new Error(r.stderr || r.error?.message || `${args[0]} failed`);
  return r.stdout;
}
const sql = (database, query) =>
  inDatabase([
    "psql",
    "-U",
    "buildmoot",
    "-d",
    database,
    "-v",
    "ON_ERROR_STOP=1",
    "-Atc",
    query,
  ]);
const rowCounts = (database) =>
  sql(
    database,
    `SELECT table_name || ' ' || (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I', table_name), false, true, '')))[1]
     FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> 'presence' ORDER BY 1`,
  );

mkdirSync("backups", { recursive: true });
const file = `backups/${new Date().toISOString().replaceAll(":", "-")}.dump`;
const out = openSync(file, "wx");
try {
  inDatabase(
    [
      "pg_dump",
      "-U",
      "buildmoot",
      "-Fc",
      "--exclude-table-data=presence",
      "buildmoot",
    ],
    {
      stdio: ["ignore", out, "pipe"],
    },
  );
} catch (error) {
  closeSync(out);
  rmSync(file); // a partial backup is worse than none
  throw error;
}
closeSync(out);
console.log(`Saved ${file}`);

if (process.argv.includes("--test")) {
  const copy = `restore_test_${Date.now()}`;
  sql("postgres", `CREATE DATABASE ${copy}`);
  const input = openSync(file, "r");
  try {
    inDatabase(
      ["pg_restore", "-U", "buildmoot", "-d", copy, "--exit-on-error"],
      {
        stdio: [input, "pipe", "pipe"],
      },
    );
    const [before, after] = [rowCounts("buildmoot"), rowCounts(copy)];
    if (!after || before !== after)
      throw new Error(
        `Row counts differ.\nNow:\n${before}\nRestored:\n${after}`,
      );
    console.log(`Restored and compared:\n${after.trim()}`);
  } finally {
    closeSync(input);
    sql("postgres", `DROP DATABASE ${copy} WITH (FORCE)`);
  }
}
