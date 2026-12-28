import assert from "node:assert/strict";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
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
    "0011_agents.sql",
    "0012_codex.sql",
    "0013_tasks.sql",
    "0014_plans.sql",
    "0015_parallel.sql",
    "0016_merges.sql",
    "0017_files.sql",
    "0018_sessions.sql",
    "0019_agent_settings.sql",
    "0020_sandbox_cost.sql",
    "0021_roles.sql",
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

test("runs and keys from before there were several agents become Claude's", async (t) => {
  const { pool, drop } = await createTestDatabase();
  const folder = await mkdtemp(path.join(tmpdir(), "buildmoot-migrations-"));
  t.after(async () => {
    await rm(folder, { recursive: true });
    await drop();
  });
  const all = fileURLToPath(new URL("../migrations/", import.meta.url));
  await cp(all, folder, {
    recursive: true,
    filter: (file) => !/001[1-9]_\w+\.sql$/.test(file),
  });
  await migrate(pool, pathToFileURL(`${folder}/`));
  await pool.query(`
    INSERT INTO workspace (name) VALUES ('One'), ('Two');
    INSERT INTO person (github_id, login) VALUES (1, 'ana');
    INSERT INTO provider_key (workspace_id, provider, encrypted, hint, added_by)
      SELECT w.id, 'anthropic', '', 'abcd', p.id FROM workspace w, person p;
    INSERT INTO session (id, workspace_id, goal) SELECT gen_random_uuid(), id, 'Goal' FROM workspace;
    INSERT INTO run (session_id, task, status, request_seq, limit_micros)
      SELECT id, 'Old', 'done', 1, 1 FROM session`);
  assert.deepEqual(await migrate(pool), [
    "0011_agents.sql",
    "0012_codex.sql",
    "0013_tasks.sql",
    "0014_plans.sql",
    "0015_parallel.sql",
    "0016_merges.sql",
    "0017_files.sql",
    "0018_sessions.sql",
    "0019_agent_settings.sql",
  ]);
  const { rows } = await pool.query(
    `SELECT w.name, r.agent_name, r.agent_kind, r.provider, a.workspace_id = w.id AS own
     FROM run r JOIN session s ON s.id = r.session_id JOIN workspace w ON w.id = s.workspace_id
     JOIN agent a ON a.id = r.agent_id ORDER BY w.name`,
  );
  const claude = {
    ...{ agent_name: "Claude", agent_kind: "claude" },
    ...{ provider: "anthropic", own: true },
  };
  assert.deepEqual(rows, [
    { name: "One", ...claude },
    { name: "Two", ...claude },
  ]);
  const { rows: agents } = await pool.query(
    `SELECT string_agg(name, ', ' ORDER BY created_at) AS names FROM agent GROUP BY workspace_id`,
  );
  assert.deepEqual(agents, [
    { names: "Claude, Codex" },
    { names: "Claude, Codex" },
  ]);
});

test("each earlier request becomes a task, and a retry belongs to the same one", async (t) => {
  const { pool, drop } = await createTestDatabase();
  const folder = await mkdtemp(path.join(tmpdir(), "buildmoot-migrations-"));
  t.after(async () => {
    await rm(folder, { recursive: true });
    await drop();
  });
  const all = fileURLToPath(new URL("../migrations/", import.meta.url));
  await cp(all, folder, {
    recursive: true,
    filter: (file) => !/001[3-9]_\w+\.sql$/.test(file),
  });
  await migrate(pool, pathToFileURL(`${folder}/`));
  const long = `Many words\n${"word ".repeat(40)}end`;
  const { rows: before } = await pool.query(
    `WITH w AS (INSERT INTO workspace (name) VALUES ('One') RETURNING id),
       a AS (INSERT INTO agent (workspace_id, name, kind, provider) SELECT id, 'Claude', 'claude', 'anthropic' FROM w RETURNING id),
       p AS (INSERT INTO person (github_id, login) VALUES (1, 'ana') RETURNING id),
       s AS (INSERT INTO session (id, workspace_id, goal, last_seq)
         SELECT gen_random_uuid(), id, g, CASE g WHEN 'Used' THEN 3 ELSE 0 END FROM w, unnest(ARRAY['Used', 'Empty']) g RETURNING id, goal),
       e AS (INSERT INTO event (session_id, seq, actor_type, actor_id, type, payload)
         SELECT s.id, n, 'person', p.id, 'run.requested', '{}' FROM s, p, generate_series(1, 3) n WHERE goal = 'Used'),
       r1 AS (INSERT INTO run (session_id, task, status, request_seq, limit_micros, agent_id, agent_name, agent_kind, provider)
         SELECT s.id, '@claude: fix  it', 'failed', 1, 1, a.id, 'Claude', 'claude', 'anthropic' FROM s, a WHERE goal = 'Used' RETURNING *),
       r2 AS (INSERT INTO run (session_id, task, status, request_seq, limit_micros, agent_id, agent_name, agent_kind, provider, retry_of)
         SELECT session_id, task, 'done', 2, 1, agent_id, agent_name, agent_kind, provider, id FROM r1 RETURNING id),
       r3 AS (INSERT INTO run (session_id, task, status, request_seq, limit_micros, agent_id, agent_name, agent_kind, provider)
         SELECT session_id, $1, 'done', 3, 1, agent_id, agent_name, agent_kind, provider FROM r1 RETURNING id)
     SELECT r1.id AS one, r2.id AS two, r3.id AS three, p.id AS ana, a.id AS claude FROM r1, r2, r3, p, a`,
    [long],
  );
  const { one, two, three, ana, claude } = before[0];
  assert.deepEqual(await migrate(pool), [
    "0013_tasks.sql",
    "0014_plans.sql",
    "0015_parallel.sql",
    "0016_merges.sql",
    "0017_files.sql",
    "0018_sessions.sql",
    "0019_agent_settings.sql",
  ]);

  const { rows } = await pool.query(
    `SELECT s.goal, s.last_seq, e.seq, e.payload, t.title, t.description, t.approved_version,
       (SELECT array_agg(id ORDER BY request_seq) FROM run WHERE task_id = t.id) AS runs
     FROM session s LEFT JOIN task t ON t.session_id = s.id
       LEFT JOIN event e ON e.session_id = s.id AND e.payload->>'taskId' = t.id::text
     ORDER BY s.goal, t.position`,
  );
  assert.deepEqual(
    rows.map((r) => [r.goal, r.last_seq, r.seq, r.title, r.runs]),
    [
      ["Empty", 0, null, null, null],
      ["Used", 5, 4, "fix it", [one, two]],
      ["Used", 5, 5, rows[2].title, [three]],
    ],
  );
  assert.match(rows[2].title, /^Many words word .*…$/);
  assert.equal(rows[2].title.length, 120);
  assert.equal(rows[2].description, long);
  assert.equal(rows[2].approved_version, 1); // whoever asked for it wanted it
  const { taskId, runIds, ...payload } = rows[1].payload;
  assert.deepEqual(runIds.toSorted(), [one, two].toSorted());
  assert.ok(taskId);
  // The same as when people make one today.
  assert.deepEqual(payload, {
    ...{ title: "fix it", description: "", checks: [], files: [] },
    ...{ responsible: ana, agentId: claude, waitsFor: [] },
  });
});

test("code from before people approved work becomes one step for each run", async (t) => {
  const { pool, drop } = await createTestDatabase();
  const folder = await mkdtemp(path.join(tmpdir(), "buildmoot-migrations-"));
  t.after(async () => {
    await rm(folder, { recursive: true });
    await drop();
  });
  const all = fileURLToPath(new URL("../migrations/", import.meta.url));
  await cp(all, folder, {
    recursive: true,
    filter: (file) => !/001[6-9]_\w+\.sql$/.test(file),
  });
  await migrate(pool, pathToFileURL(`${folder}/`));
  // The second run built on the first one. The third did not, so it stayed beside them.
  await pool.query(`
    INSERT INTO workspace (name) VALUES ('One');
    INSERT INTO agent (workspace_id, name, kind, provider) SELECT id, 'Claude', 'claude', 'anthropic' FROM workspace;
    INSERT INTO session (id, workspace_id, goal) SELECT gen_random_uuid(), id, 'Goal' FROM workspace;
    INSERT INTO project (workspace_id, github_id, installation_id, full_name, default_branch, setup_command)
      SELECT id, 1, 1, 'a/app', 'main', '' FROM workspace;
    INSERT INTO task (session_id, position, title, description) SELECT id, n, n::text, '' FROM session, generate_series(1, 3) n;
    INSERT INTO run (session_id, project_id, task_id, task, status, request_seq, limit_micros, agent_id, agent_name, agent_kind, provider, commit_sha, combined)
      SELECT t.session_id, p.id, t.id, t.title, 'done', position, 1, a.id, a.name, a.kind, a.provider, 'c', position < 3
      FROM task t, project p, agent a WHERE a.name = 'Claude';
    INSERT INTO run_changes SELECT id, task::bytea FROM run;
    UPDATE run SET continues = (SELECT id FROM run WHERE task = '1') WHERE task = '2';
    INSERT INTO session_code SELECT session_id, project_id, id FROM run WHERE task = '2'`);
  assert.deepEqual(await migrate(pool), [
    "0016_merges.sql",
    "0017_files.sql",
    "0018_sessions.sql",
    "0019_agent_settings.sql",
  ]);
  const { rows } = await pool.query(
    `SELECT r.task, convert_from(s.patch, 'UTF8') AS patch, s.commit_sha, p.task AS previous, c.step_id IS NOT NULL AS newest
     FROM code_step s JOIN run r ON r.id = s.run_id LEFT JOIN code_step b ON b.id = s.previous
       LEFT JOIN run p ON p.id = b.run_id LEFT JOIN session_code c ON c.step_id = s.id ORDER BY r.task`,
  );
  const step = { commit_sha: "c" };
  assert.deepEqual(rows, [
    { ...step, task: "1", patch: "1", previous: null, newest: false },
    { ...step, task: "2", patch: "2", previous: "1", newest: true },
  ]);
});
