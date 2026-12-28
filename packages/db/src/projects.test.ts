import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as db from "./index.ts";
import { addMember, createTestDatabase } from "./testing.ts";

async function setup(t: TestContext) {
  const { pool, drop } = await createTestDatabase();
  t.after(drop);
  await db.migrate(pool);
  const { actor, workspaceId } = await addMember(pool, "Team", 1);
  const add = async (githubId: number) => {
    const repository = {
      githubId,
      installationId: 9,
      fullName: `a/${githubId}`,
      defaultBranch: "main",
    };
    await db.saveChoices(pool, actor.id, [repository]);
    await db.connectProject(pool, actor.id, workspaceId, githubId);
    const list = await db.listProjects(pool, actor.id, workspaceId);
    return list.find((p) => p.fullName === `a/${githubId}`)!.id;
  };
  const checkouts = async () =>
    (await db.listProjects(pool, actor.id, workspaceId)).map((p) => p.checkout);
  const beat = (id: string) =>
    pool.query(
      "INSERT INTO runner (id) VALUES ($1) ON CONFLICT (id) DO UPDATE SET last_seen_at = now()",
      [id],
    );
  return { pool, workspaceId, personId: actor.id, add, checkouts, beat };
}

test("each checkout goes to one runner, and repeated requests wait together", async (t) => {
  const { pool, personId, add, beat } = await setup(t);
  await beat("r1");
  const ids = [await add(2 ** 40), await add(2), await add(3)]; // GitHub's numbers can be large
  const requests = [...ids, ...ids, ...ids];
  await Promise.all(
    requests.map((id) => db.requestCheckout(pool, personId, id)),
  );
  const jobs = await Promise.all(
    Array.from({ length: 6 }, () => db.claimCheckout(pool, "r1")),
  );
  const names = jobs.flatMap((j) => (j ? [j.fullName] : []));
  assert.deepEqual(names.sort(), [`a/${2 ** 40}`, "a/2", "a/3"].sort());
  assert.equal(
    jobs.find((j) => j?.fullName === `a/${2 ** 40}`)?.githubId,
    2 ** 40,
  );
});

test("a checkout reports its result, and one left by a crashed runner fails", async (t) => {
  const { pool, personId, add, checkouts, beat } = await setup(t);
  const id = await add(1);
  await beat("r1");
  await db.requestCheckout(pool, personId, id);
  const job = await db.claimCheckout(pool, "r1");
  const result = {
    status: "ready",
    commit: "abc",
    output: "done\0",
    problem: null,
  } as const;
  await db.finishCheckout(pool, job!.id, result);
  assert.deepEqual(await checkouts(), [{ ...result, output: "done\uFFFD" }]);

  await db.requestCheckout(pool, personId, id);
  await db.claimCheckout(pool, "r1");
  await db.claimCheckout(pool, "r2");
  assert.equal((await checkouts())[0]?.status, "running");
  await pool.query(
    "UPDATE runner SET last_seen_at = now() - interval '2 minutes'",
  );
  await db.claimCheckout(pool, "r2");
  assert.equal((await checkouts())[0]?.status, "failed");
});

test("a list of choices expires", async (t) => {
  const { pool, personId, add } = await setup(t);
  await add(1);
  assert.equal((await db.listChoices(pool, personId)).length, 1);
  await pool.query("UPDATE repository_choice SET expires_at = now()");
  assert.deepEqual(await db.listChoices(pool, personId), []);
});

test("a maintainer cannot connect a repository, even one they can write to", async (t) => {
  const { pool, workspaceId } = await setup(t);
  const { actor: member } = await addMember(pool, "Other", 2);
  await pool.query(
    "INSERT INTO member (workspace_id, person_id, role) VALUES ($1, $2, 'maintainer')",
    [workspaceId, member.id],
  );
  const repository = {
    githubId: 5,
    installationId: 9,
    fullName: "a/5",
    defaultBranch: "main",
  };
  await db.saveChoices(pool, member.id, [repository]);
  await assert.rejects(
    db.connectProject(pool, member.id, workspaceId, 5),
    db.NotAllowed,
  );
  assert.deepEqual(await db.listProjects(pool, member.id, workspaceId), []);
});
