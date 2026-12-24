import { randomUUID } from "node:crypto";
import type { Actor } from "@buildmoot/shared";
import {
  connectProject,
  createPool,
  createVault,
  findSignedIn,
  invite,
  listProjects,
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

/** Connects a repository to a workspace, as its owner would. */
export async function addProject(
  pool: Pool,
  ownerId: string,
  workspaceId: string,
  repository: Repository = {
    githubId: 100,
    installationId: 9,
    fullName: "a/app",
    defaultBranch: "main",
  },
): Promise<string> {
  await saveKey(pool, testVault, ownerId, workspaceId, "test-key"); // runs need one
  await saveChoices(pool, ownerId, [repository]);
  await connectProject(pool, ownerId, workspaceId, repository.githubId);
  const projects = await listProjects(pool, ownerId, workspaceId);
  return projects.find((p) => p.fullName === repository.fullName)!.id;
}
