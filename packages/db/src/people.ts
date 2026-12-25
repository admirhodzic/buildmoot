import { createHash, randomBytes } from "node:crypto";
import {
  FIRST_AGENTS,
  type Me,
  type Role,
  type WorkspacePerson,
} from "@buildmoot/shared";
import { addAgent } from "./agents.ts";
import { transaction, type Pool, type Transaction } from "./index.ts";
import { requireOwner } from "./spending.ts";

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

/** Invites someone, creating the workspace if it is new. The first person in a workspace owns it. */
export function invite(
  pool: Pool,
  workspace: string,
  account: GitHubAccount,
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
    const role = await letIn(client, id, account, created ? "owner" : "member");
    return { role, created };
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

/** Lets someone into a workspace, and so into all of its sessions. Only for owners. */
export async function invitePerson(
  pool: Pool,
  ownerId: string,
  workspaceId: string,
  account: GitHubAccount,
): Promise<void> {
  await requireOwner(pool, ownerId, workspaceId);
  await transaction(pool, (client) =>
    letIn(client, workspaceId, account, "member"),
  );
}

/** Withdraws an invitation or a membership. Only for owners, who cannot be removed this way. */
export async function removeMember(
  pool: Pool,
  ownerId: string,
  workspaceId: string,
  githubId: number,
): Promise<void> {
  await requireOwner(pool, ownerId, workspaceId);
  await transaction(pool, async (client) => {
    await client.query(
      "DELETE FROM invite WHERE workspace_id = $1 AND github_id = $2 AND role = 'member'",
      [workspaceId, githubId],
    );
    await client.query(
      `DELETE FROM member USING person WHERE person.id = person_id AND workspace_id = $1
         AND github_id = $2 AND role = 'member'`,
      [workspaceId, githubId],
    );
  });
}

/** Withdraws an invitation or a membership. It takes effect on the person's next request. */
export function removePerson(
  pool: Pool,
  workspace: string,
  githubId: number,
): Promise<boolean> {
  return transaction(pool, async (client) => {
    const id = await findWorkspace(client, workspace);
    if (!id) throw new Error(`There is no workspace called "${workspace}"`);
    const invited = await client.query(
      "DELETE FROM invite WHERE workspace_id = $1 AND github_id = $2",
      [id, githubId],
    );
    const member = await client.query(
      "DELETE FROM member USING person WHERE person.id = person_id AND workspace_id = $1 AND github_id = $2",
      [id, githubId],
    );
    return Boolean(invited.rowCount || member.rowCount);
  });
}
