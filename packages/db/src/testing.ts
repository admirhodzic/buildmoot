import { randomUUID } from "node:crypto";
import type { Actor } from "@buildmoot/shared";
import {
  approveWork,
  claimMerge,
  connectProject,
  createPool,
  createVault,
  findSignedIn,
  finishMerge,
  invite,
  listProjects,
  readWork,
  saveChoices,
  saveKey,
  signIn,
  type Pool,
  type Repository,
} from "./index.ts";

interface TestDatabase {
  pool: Pool;
  /** Opens another pool, as a second process would. */
  connect: () => Pool;
  drop: () => Promise<void>;
}

/** Gives a test its own empty database. Needs `npm run db:up`. */
export async function createTestDatabase(): Promise<TestDatabase> {
  const name = `test_${randomUUID().replaceAll("-", "")}`;
  const admin = createPool();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } catch (cause) {
    await admin.end();
    throw new Error(
      "The tests need the database. Start it with: npm run db:up",
      { cause },
    );
  }
  const pools: Pool[] = [];
  const connect = () => {
    const pool = createPool(name);
    pools.push(pool);
    return pool;
  };
  return {
    pool: connect(),
    connect,
    async drop() {
      await Promise.all(pools.filter((p) => !p.ended).map((p) => p.end()));
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}

/** Invites GitHub account number `githubId` to a workspace and signs it in. */
export async function addMember(
  pool: Pool,
  workspace: string,
  githubId: number,
) {
  const account = { id: githubId, login: `user${githubId}` };
  await invite(pool, workspace, account);
  const token = (await signIn(pool, account))!;
  const me = (await findSignedIn(pool, token))!;
  const actor: Actor = { type: "person", id: me.id };
  return {
    token,
    actor,
    workspaceId: me.workspaces.find((w) => w.name === workspace)!.id,
  };
}

export const testVault = createVault(Buffer.alloc(32, 7).toString("base64"))!;

/** Connects a repository to a workspace, as its admin would. */
export async function addProject(
  pool: Pool,
  adminId: string,
  workspaceId: string,
  repository: Repository = {
    githubId: 100,
    installationId: 9,
    fullName: "a/app",
    defaultBranch: "main",
  },
): Promise<string> {
  await saveKey(pool, testVault, adminId, workspaceId, "anthropic", "test-key"); // runs need one
  await saveChoices(pool, adminId, [repository]);
  await connectProject(pool, adminId, workspaceId, repository.githubId);
  const projects = await listProjects(pool, adminId, workspaceId);
  const { id } = projects.find((p) => p.fullName === repository.fullName)!;
  // Most tests are not about reviews, and would find one more run than they asked for.
  await pool.query("UPDATE project SET auto_review = false WHERE id = $1", [
    id,
  ]);
  return id;
}

/** Approves finished work and lets it join, as runner r1 would. `patch` is all of the session's code then. */
export async function joinWork(
  pool: Pool,
  { sessionId, actor }: { sessionId: string; actor: Actor },
  runId: string,
  patch: string | Buffer,
): Promise<void> {
  await approveWork(pool, { sessionId, actor, key: randomUUID() }, runId);
  const job = await claimMerge(pool, "r1");
  if (job?.runId !== runId) throw new Error("Other work has its turn first");
  const { commit } = await readWork(pool, runId);
  await finishMerge(pool, "r1", job, {
    ...{ result: "joined", checked: false, commit },
    changes: { files: 1, added: 1, removed: 0, patch: Buffer.from(patch) },
  });
}
