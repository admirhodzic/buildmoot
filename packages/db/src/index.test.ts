import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { migrate } from "./index.ts";
import { createTestDatabase } from "./testing.ts";

test("several processes can migrate at once, and each migration runs once", async (t) => {
  const { pool, drop } = await createTestDatabase();
  t.after(drop);
  const results = await Promise.all([
    migrate(pool),
    migrate(pool),
    migrate(pool),
  ]);
  assert.deepEqual(results.flat(), [
    "0001_runner.sql",
    "0002_event_log.sql",
    "0003_people.sql",
    "0004_projects.sql",
    "0005_runs.sql",
    "0006_spending.sql",
    "0007_changes.sql",
    "0008_live.sql",
    "0009_steering.sql",
    "0010_publications.sql",
  ]);
  assert.deepEqual(await migrate(pool), []);
});

test("a failed migration leaves nothing behind", async (t) => {
  const { pool, drop } = await createTestDatabase();
  const folder = await mkdtemp(path.join(tmpdir(), "buildmoot-"));
  t.after(async () => {
    await drop();
    await rm(folder, { recursive: true });
  });
  await writeFile(
    path.join(folder, "0001_good.sql"),
    "CREATE TABLE good (id int);",
  );
  await writeFile(
    path.join(folder, "0002_bad.sql"),
    "CREATE TABLE bad (id nonsense);",
  );
  await assert.rejects(migrate(pool, pathToFileURL(folder + path.sep)));
  const { rows } = await pool.query(
    "SELECT to_regclass('good') AS good, to_regclass('migration') AS log",
  );
  assert.deepEqual(rows, [{ good: null, log: null }]);
});
