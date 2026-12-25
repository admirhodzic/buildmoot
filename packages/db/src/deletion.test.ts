import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import * as db from "./index.ts";
import {
  addMember,
  addProject,
  createTestDatabase,
  joinWork,
} from "./testing.ts";

test("a deleted session leaves nothing behind, and others stay whole", async (t) => {
  const { pool, drop } = await createTestDatabase();
  t.after(drop);
  await db.migrate(pool);
  await pool.query("INSERT INTO runner (id) VALUES ('r1')");
  const { actor: ana, workspaceId } = await addMember(pool, "Team", 1);
  const { actor: ben } = await addMember(pool, "Team", 2);
  const { actor: cat } = await addMember(pool, "Team", 3);
  const { actor: eve } = await addMember(pool, "Other", 4);
  const projectId = await addProject(pool, ana.id, workspaceId);

  /** A session of Ben's with something in every table that belongs to sessions. Its last run waits. */
  const fill = async () => {
    const sessionId = randomUUID();
    const by = () => ({ sessionId, key: randomUUID(), actor: ben });
    await db.createSession(pool, by(), workspaceId, "Goal");
    const file = await db.addFile(pool, by(), "a.md", Buffer.from("a"));
    await db.commentOnFile(pool, by(), file, "", "Why?");
    await pool.query(
      "INSERT INTO file_update (file_id, number, data) VALUES ($1, 1, 'x')",
      [file.fileId],
    );
    await db.markPresent(pool, ben.id, sessionId, randomUUID());
    const work = async (task: string) => {
      await db.startRun(pool, by(), projectId, task);
      const job = (await db.claimRun(pool, "r1"))!;
      const started = {
        type: "run.started",
        payload: { commit: "c" },
      } as const;
      await db.recordProgress(pool, "r1", job, 1, started);
      await db.finishRun(pool, "r1", job, 2, {
        ...{ status: "done", problem: null, cost: 0, sandboxSeconds: 0 },
        changes: { files: 1, added: 1, removed: 0, patch: Buffer.from(task) },
      });
      return job.id;
    };
    for (const task of ["one", "two"])
      await joinWork(pool, { sessionId, actor: ben }, await work(task), task);
    const { rows } = await pool.query(
      "SELECT id FROM run WHERE session_id = $1 ORDER BY request_seq",
      [sessionId],
    );
    // Runs, code and reviews that point at each other.
    await pool.query(
      "UPDATE run SET retry_of = $2, revises = $2 WHERE id = $1",
      [rows[1].id, rows[0].id],
    );
    await pool.query(
      "INSERT INTO finding (id, review_id, position, file, text) VALUES (gen_random_uuid(), $1, 0, 'a', 'x')",
      [rows[0].id],
    );
    await db.requestPullRequest(pool, by(), rows[1].id, "Title", "http://x");
    return { sessionId, by };
  };
  const count = async () => {
    const { rows } = await pool.query<{ name: string }>(
      "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'",
    );
    const counts: Record<string, number> = {};
    for (const { name } of rows)
      counts[name] = (
        await pool.query(`SELECT count(*)::int AS n FROM ${name}`)
      ).rows[0].n;
    return counts;
  };
  const end = () => pool.query("UPDATE publication SET status = 'done'");

  await fill();
  await end();
  const before = await count();
  const { sessionId, by } = await fill();
  const after = await count();
  const { rows: owned } = await pool.query<{ name: string }>(
    `WITH RECURSIVE below AS (SELECT 'session'::regclass::oid AS id
       UNION SELECT conrelid FROM pg_constraint JOIN below ON confrelid = below.id WHERE contype = 'f')
     SELECT id::regclass::text AS name FROM below`,
  );
  for (const { name } of owned)
    assert.ok(after[name]! > before[name]!, `this test does not fill ${name}`);

  const remove = (who: typeof ana) => db.deleteSession(pool, who.id, sessionId);
  await assert.rejects(remove(ben), /still at work/); // the pull request
  await end();
  await db.startRun(pool, by(), projectId, "three");
  await assert.rejects(remove(ben), /still at work/);
  await pool.query("UPDATE run SET status = 'stopped' WHERE status = 'queued'");
  await assert.rejects(remove(eve), db.SessionNotFound);
  await assert.rejects(remove(cat), /Only the person who started/);
  await assert.rejects(
    pool.query("DELETE FROM event WHERE session_id = $1", [sessionId]),
    /append-only/,
  );

  await remove(ben);
  assert.deepEqual(await count(), before);
  await assert.rejects(
    db.readEvents(pool, ben.id, sessionId),
    db.SessionNotFound,
  );
  await assert.rejects(remove(ben), db.SessionNotFound);

  // Owners can delete what others started.
  const [other] = await db.listSessions(pool, ana.id, workspaceId);
  await db.deleteSession(pool, ana.id, other!.id);
  assert.deepEqual(await db.listSessions(pool, ana.id, workspaceId), []);
});
