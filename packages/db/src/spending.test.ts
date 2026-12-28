import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import * as db from "./index.ts";
import {
  addMember,
  addProject,
  createTestDatabase,
  testVault,
} from "./testing.ts";

const KEY = "sk-ant-secret-abcd";

test("an encrypted key opens only with the same secret, for the same workspace, unchanged", () => {
  const encrypted = testVault.close("w1", "anthropic", KEY);
  assert.equal(testVault.open("w1", "anthropic", encrypted), KEY);
  assert.ok(!encrypted.includes("secret"));
  assert.notDeepEqual(testVault.close("w1", "anthropic", KEY), encrypted);
  assert.throws(() => testVault.open("w2", "anthropic", encrypted));
  const other = db.createVault(Buffer.alloc(32, 8).toString("base64"))!;
  assert.throws(() => other.open("w1", "anthropic", encrypted));
  for (const i of [1, 13, encrypted.length - 1]) {
    const changed = Buffer.from(encrypted);
    changed[i]! ^= 1;
    assert.throws(() => testVault.open("w1", "anthropic", changed));
  }
  assert.throws(() =>
    testVault.open("w1", "anthropic", encrypted.subarray(0, 20)),
  );

  assert.equal(db.createVault(undefined), null);
  assert.throws(() => db.createVault("c2hvcnQ="), /32 bytes/);
});

test("only admins change a workspace's key and limit, and nobody can read the key", async (t) => {
  const { pool, drop } = await createTestDatabase();
  t.after(drop);
  await db.migrate(pool);
  const ana = await addMember(pool, "Team", 1);
  const ben = await addMember(pool, "Team", 2);
  const eve = await addMember(pool, "Eve's", 3);
  const { workspaceId } = ana;
  const read = (who: typeof ana) =>
    db.readSpending(pool, who.actor.id, workspaceId);
  assert.deepEqual(await read(ben), { keys: [], runLimit: 5_000_000 });

  for (const { actor } of [ben, eve]) {
    for (const attempt of [
      () => db.requireRole(pool, actor.id, workspaceId, "admin"),
      () =>
        db.saveKey(
          pool,
          testVault,
          actor.id,
          workspaceId,
          "anthropic",
          "stolen",
        ),
      () => db.removeKey(pool, actor.id, workspaceId, "anthropic"),
      () => db.setRunLimit(pool, actor.id, workspaceId, 10_000),
    ])
      await assert.rejects(
        attempt,
        actor === ben.actor ? db.NotAllowed : db.ProjectNotFound,
      );
  }
  await assert.rejects(read(eve), db.ProjectNotFound);

  await db.saveKey(
    pool,
    testVault,
    ana.actor.id,
    workspaceId,
    "anthropic",
    "first-key",
  );
  await db.saveKey(
    pool,
    testVault,
    ana.actor.id,
    workspaceId,
    "anthropic",
    KEY,
  );
  await db.setRunLimit(pool, ana.actor.id, workspaceId, 20_000);
  const spending = await read(ben);
  assert.equal(spending.runLimit, 20_000);
  assert.equal(spending.keys[0]?.hint, "abcd");
  assert.equal(spending.keys[0]?.addedBy, "user1");
  assert.ok(!JSON.stringify(spending).includes("secret"));
  const { rows } = await pool.query(
    "SELECT provider_key::text AS row, encode(encrypted, 'escape') AS bytes FROM provider_key",
  );
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes("secret"));

  await db.removeKey(pool, ana.actor.id, workspaceId, "anthropic");
  assert.deepEqual((await read(ana)).keys, []);
});

test("a run uses its own workspace's key, and the limit from when it was requested", async (t) => {
  const { pool, drop } = await createTestDatabase();
  t.after(drop);
  await db.migrate(pool);
  const start = async (name: string, githubId: number, key: string) => {
    const { actor, workspaceId } = await addMember(pool, name, githubId);
    const projectId = await addProject(pool, actor.id, workspaceId);
    await db.removeKey(pool, actor.id, workspaceId, "anthropic");
    const sessionId = randomUUID();
    const request = () => ({ sessionId, key: randomUUID(), actor });
    await db.createSession(pool, request(), workspaceId, "Goal");
    const begin = () => db.startRun(pool, request(), projectId, "Do it");
    await assert.rejects(begin, db.KeyMissing);
    await db.saveKey(pool, testVault, actor.id, workspaceId, "anthropic", key);
    const { runId } = await begin();
    await db.setRunLimit(pool, actor.id, workspaceId, 10_000);
    return { runId, actor, workspaceId };
  };
  const ana = await start("Ana's", 1, "anas-key");
  const ben = await start("Ben's", 2, "bens-key");
  assert.equal(await db.openKey(pool, testVault, ana.runId), "anas-key");
  assert.equal(await db.openKey(pool, testVault, ben.runId), "bens-key");
  assert.equal((await db.claimRun(pool, "r1"))!.limit, 5_000_000);

  // Someone who can write to the database still cannot use another workspace's key.
  await pool.query(
    "UPDATE provider_key SET encrypted = (SELECT encrypted FROM provider_key WHERE workspace_id = $1)",
    [ben.workspaceId],
  );
  await assert.rejects(db.openKey(pool, testVault, ana.runId));

  await db.removeKey(pool, ben.actor.id, ben.workspaceId, "anthropic");
  assert.equal(await db.openKey(pool, testVault, ben.runId), null);
});
