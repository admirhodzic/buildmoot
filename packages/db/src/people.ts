import { createHash, randomBytes } from "node:crypto";
import {
  FIRST_AGENTS,
  type Me,
  type Role,
  type WorkspacePerson,
} from "@buildmoot/shared";
import { addAgent, SettingsProblem } from "./agents.ts";
import { transaction, type Pool, type Transaction } from "./index.ts";
import { ProjectNotFound } from "./projects.ts";
import { requireRole } from "./roles.ts";

export interface GitHubAccount {
  id: number;
  login: string;
}

export const SIGN_IN_DAYS = 30;
const hash = (token: string) => createHash("sha256").update(token).digest();

/** Signs in a member or an invited person and returns a secret token. Returns null for anyone else. */
export function signIn(
  pool: Pool,
  account: GitHubAccount,
): Promise<string | null> {
  return transaction(pool, async (client) => {
    const { rowCount } = await client.query(
      `SELECT FROM invite WHERE github_id = $1
       UNION ALL
       SELECT FROM member JOIN person ON person.id = person_id WHERE github_id = $1`,
      [account.id],
    );
    if (!rowCount) return null;

    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO person (github_id, login) VALUES ($1, $2)
       ON CONFLICT (github_id) DO UPDATE SET login = excluded.login RETURNING id`,
      [account.id, account.login],
    );
    const personId = rows[0]!.id;
    await client.query(
      `WITH accepted AS (DELETE FROM invite WHERE github_id = $1 RETURNING workspace_id, role)
       INSERT INTO member (workspace_id, person_id, role) SELECT workspace_id, $2, role FROM accepted
       ON CONFLICT DO NOTHING`,
      [account.id, personId],
    );
    await client.query("DELETE FROM sign_in WHERE expires_at < now()");
    const token = randomBytes(32).toString("base64url");
    await client.query(
      "INSERT INTO sign_in (token_hash, person_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))",
      [hash(token), personId, SIGN_IN_DAYS],
    );
    return token;
  });
}

export async function signOut(pool: Pool, token: string): Promise<void> {
  await pool.query("DELETE FROM sign_in WHERE token_hash = $1", [hash(token)]);
}

/** Who holds this token, and which workspaces they belong to now. */
export async function findSignedIn(
  pool: Pool,
  token: string,
): Promise<Me | null> {
  const { rows } = await pool.query<Me>(
    `SELECT p.id, p.github_id::float8 AS "githubId", p.login, coalesce(
       (SELECT json_agg(json_build_object('id', w.id, 'name', w.name, 'role', m.role) ORDER BY w.name, w.id)
        FROM member m JOIN workspace w ON w.id = m.workspace_id WHERE m.person_id = p.id), '[]') AS workspaces
     FROM sign_in s JOIN person p ON p.id = s.person_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hash(token)],
  );
  return rows[0] ?? null;
}

async function findWorkspace(
  client: Transaction,
  name: string,
): Promise<string | undefined> {
  const { rows } = await client.query<{ id: string }>(
    "SELECT id FROM workspace WHERE name = $1",
    [name],
  );
  if (rows.length > 1)
    throw new Error(`More than one workspace is called "${name}"`);
  return rows[0]?.id;
}

/**
 * Invites someone, creating the workspace if it is new. Without an admin, the workspace gets
 * this person as one. Someone who is in it already keeps their role.
 */
export function invite(
  pool: Pool,
  workspace: string,
  account: GitHubAccount,
  role: Role = "editor",
): Promise<{ role: Role; created: boolean }> {
  return transaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(7203452)"); // one invitation at a time
    let id = await findWorkspace(client, workspace);
    const created = !id;
    if (!id) {
      const { rows } = await client.query<{ id: string }>(
        "INSERT INTO workspace (name) VALUES ($1) RETURNING id",
        [workspace],
      );
      id = rows[0]!.id;
      for (const agent of FIRST_AGENTS) await addAgent(client, id, agent);
    }
    const { rowCount: admins } = await client.query(
      `SELECT FROM member WHERE workspace_id = $1 AND role = 'admin'
       UNION ALL SELECT FROM invite WHERE workspace_id = $1 AND role = 'admin'`,
      [id],
    );
    const given = await letIn(client, id, account, admins ? role : "admin");
    return { role: given, created };
  });
}

/** Returns the role, which stays as it is for someone who is in the workspace or invited already. */
async function letIn(
  client: Transaction,
  workspaceId: string,
  { id, login }: GitHubAccount,
  role: Role,
): Promise<Role> {
  // Someone Buildmoot knows gets in at once, because they may be signed in already.
  const { rows } = await client.query<{ role: Role }>(
    `WITH known AS (
       INSERT INTO member (workspace_id, person_id, role)
       SELECT $1, id, $4 FROM person WHERE github_id = $2
         AND NOT EXISTS (SELECT FROM invite WHERE workspace_id = $1 AND github_id = $2)
       ON CONFLICT (workspace_id, person_id) DO UPDATE SET role = member.role RETURNING role),
     new AS (
       INSERT INTO invite (workspace_id, github_id, login, role)
       SELECT $1, $2, $3, $4 WHERE NOT EXISTS (SELECT FROM known)
       ON CONFLICT (workspace_id, github_id) DO UPDATE SET login = excluded.login RETURNING role)
     SELECT role FROM known UNION ALL SELECT role FROM new`,
    [workspaceId, id, login, role],
  );
  return rows[0]!.role;
}

/** Everyone in a workspace, and everyone invited to it. */
export async function listPeople(
  pool: Pool,
  personId: string,
  workspaceId: string,
): Promise<WorkspacePerson[]> {
  const { rows } = await pool.query<WorkspacePerson>(
    `SELECT * FROM (
       SELECT github_id::float8 AS "githubId", login, role, true AS "hasJoined"
       FROM member JOIN person ON person.id = person_id WHERE workspace_id = $1
       UNION ALL
       SELECT github_id::float8, login, role, false FROM invite WHERE workspace_id = $1) everyone
     WHERE EXISTS (SELECT FROM member WHERE workspace_id = $1 AND person_id = $2)
     ORDER BY "hasJoined" DESC, lower(login)`,
    [workspaceId, personId],
  );
  return rows;
}

/** Lets someone into a workspace, and so into all of its sessions. Only for admins. */
export async function invitePerson(
  pool: Pool,
  adminId: string,
  workspaceId: string,
  account: GitHubAccount,
  role: Role,
): Promise<void> {
  await requireRole(pool, adminId, workspaceId, "admin");
  await transaction(pool, (client) =>
    letIn(client, workspaceId, account, role),
  );
}

/** Makes everyone else who changes roles or removes people wait, so that two admins cannot remove each other. */
const lockPeople = (client: Transaction, workspaceId: string) =>
  client.query("SELECT FROM workspace WHERE id = $1 FOR NO KEY UPDATE", [
    workspaceId,
  ]);

/** Throws if nobody but this person could manage the workspace. */
async function checkLastAdmin(
  client: Transaction,
  workspaceId: string,
  githubId: number,
): Promise<void> {
  const { rows } = await client.query<{ login: string; github_id: string }>(
    `SELECT login, github_id FROM member JOIN person ON person.id = person_id
     WHERE workspace_id = $1 AND role = 'admin' LIMIT 2`,
    [workspaceId],
  );
  if (rows.length === 1 && Number(rows[0]!.github_id) === githubId)
    throw new SettingsProblem(
      `${rows[0]!.login} is the only admin. Make someone else an admin first.`,
    );
}

/** Pages that are open notice at once that someone's role is another one. */
const tellEveryone = (client: Transaction) =>
  client.query("SELECT pg_notify('session', '')");

/** Gives a member or an invited person another role. Only for admins, and one of them always stays. */
export function changeRole(
  pool: Pool,
  adminId: string,
  workspaceId: string,
  githubId: number,
  role: Role,
): Promise<void> {
  return transaction(pool, async (client) => {
    await lockPeople(client, workspaceId);
    await requireRole(client, adminId, workspaceId, "admin");
    if (role !== "admin") await checkLastAdmin(client, workspaceId, githubId);
    const values = [workspaceId, githubId, role];
    const invited = await client.query(
      "UPDATE invite SET role = $3 WHERE workspace_id = $1 AND github_id = $2",
      values,
    );
    const member = await client.query(
      `UPDATE member SET role = $3 FROM person
       WHERE person.id = person_id AND workspace_id = $1 AND github_id = $2`,
      values,
    );
    if (!invited.rowCount && !member.rowCount) throw new ProjectNotFound();
    await tellEveryone(client);
  });
}

async function remove(
  client: Transaction,
  workspaceId: string,
  githubId: number,
): Promise<boolean> {
  const invited = await client.query(
    "DELETE FROM invite WHERE workspace_id = $1 AND github_id = $2",
    [workspaceId, githubId],
  );
  const member = await client.query(
    "DELETE FROM member USING person WHERE person.id = person_id AND workspace_id = $1 AND github_id = $2",
    [workspaceId, githubId],
  );
  await tellEveryone(client);
  return Boolean(invited.rowCount || member.rowCount);
}

/** Withdraws an invitation or a membership. Only for admins, and one of them always stays. */
export function removeMember(
  pool: Pool,
  adminId: string,
  workspaceId: string,
  githubId: number,
): Promise<void> {
  return transaction(pool, async (client) => {
    await lockPeople(client, workspaceId);
    await requireRole(client, adminId, workspaceId, "admin");
    await checkLastAdmin(client, workspaceId, githubId);
    await remove(client, workspaceId, githubId);
  });
}

/**
 * The same for whoever runs the server. The only admin can go too if nobody else is left, and then the
 * next person who is invited is the admin.
 */
export function removePerson(
  pool: Pool,
  workspace: string,
  githubId: number,
): Promise<boolean> {
  return transaction(pool, async (client) => {
    const id = await findWorkspace(client, workspace);
    if (!id) throw new Error(`There is no workspace called "${workspace}"`);
    await lockPeople(client, id);
    const others = await client.query(
      `SELECT FROM member JOIN person ON person.id = person_id WHERE workspace_id = $1 AND github_id <> $2
       UNION ALL SELECT FROM invite WHERE workspace_id = $1 AND github_id <> $2`,
      [id, githubId],
    );
    if (others.rowCount) await checkLastAdmin(client, id, githubId);
    return remove(client, id, githubId);
  });
}
