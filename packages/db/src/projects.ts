import type {
  Checkout,
  Project,
  ProjectSettings,
  RepositoryChoice,
} from "@buildmoot/shared";
import { transaction, type Pool } from "./index.ts";

/** There is no such project or workspace, or the person may not do this to it. Callers cannot tell which. */
export class ProjectNotFound extends Error {}

export interface Repository extends RepositoryChoice {
  installationId: number;
  defaultBranch: string;
}

/** Replaces what a person can choose from. The list must come from GitHub, asked as that person. */
export function saveChoices(
  pool: Pool,
  personId: string,
  list: Repository[],
): Promise<void> {
  return transaction(pool, async (client) => {
    await client.query(
      "DELETE FROM repository_choice WHERE person_id = $1 OR expires_at < now()",
      [personId],
    );
    await client.query(
      `INSERT INTO repository_choice
       SELECT $1, r."githubId", r."installationId", r."fullName", r."defaultBranch", now() + interval '1 hour'
       FROM jsonb_to_recordset($2)
         AS r("githubId" bigint, "installationId" bigint, "fullName" text, "defaultBranch" text)
       ON CONFLICT DO NOTHING`,
      [personId, JSON.stringify(list)],
    );
  });
}

export async function listChoices(
  pool: Pool,
  personId: string,
): Promise<RepositoryChoice[]> {
  const { rows } = await pool.query<RepositoryChoice>(
    `SELECT github_id::float8 AS "githubId", full_name AS "fullName" FROM repository_choice
     WHERE person_id = $1 AND expires_at > now() ORDER BY full_name`,
    [personId],
  );
  return rows;
}

const MEMBER =
  "EXISTS (SELECT FROM member m WHERE m.workspace_id = p.workspace_id AND m.person_id = $1";
const IS_MEMBER = `${MEMBER})`;
const IS_OWNER = `${MEMBER} AND m.role = 'owner')`;

export async function listProjects(
  pool: Pool,
  personId: string,
  workspaceId: string,
): Promise<Project[]> {
  const { rows } = await pool.query<Project>(
    `SELECT p.id, p.full_name AS "fullName", p.default_branch AS "defaultBranch",
       p.setup_command AS "setupCommand", p.check_command AS "checkCommand", p.auto_review AS "autoReview", p.instructions,
       (SELECT json_build_object('status', c.status, 'commit', c.commit_sha, 'output', c.output, 'problem', c.problem)
        FROM checkout c WHERE c.project_id = p.id ORDER BY c.created_at DESC LIMIT 1) AS checkout
     FROM project p WHERE p.workspace_id = $2 AND ${IS_MEMBER} ORDER BY p.full_name`,
    [personId, workspaceId],
  );
  return rows;
}

/** An owner connects one of the repositories GitHub listed for them. Repeating it changes nothing. */
export async function connectProject(
  pool: Pool,
  personId: string,
  workspaceId: string,
  githubId: number,
): Promise<void> {
  const { rowCount } = await pool.query(
    `INSERT INTO project (workspace_id, github_id, installation_id, full_name, default_branch, setup_command)
     SELECT m.workspace_id, c.github_id, c.installation_id, c.full_name, c.default_branch, ''
     FROM repository_choice c JOIN member m ON m.person_id = c.person_id
     WHERE c.person_id = $1 AND m.workspace_id = $2 AND m.role = 'owner'
       AND c.github_id = $3 AND c.expires_at > now()
     ON CONFLICT (workspace_id, github_id) DO UPDATE SET installation_id = excluded.installation_id,
       full_name = excluded.full_name, default_branch = excluded.default_branch`,
    [personId, workspaceId, githubId],
  );
  if (!rowCount) throw new ProjectNotFound();
}

const tidyText = (text: string) => text.replaceAll("\0", "").toWellFormed();

export async function changeProject(
  pool: Pool,
  personId: string,
  projectId: string,
  { setupCommand, checkCommand, autoReview, instructions }: ProjectSettings,
): Promise<void> {
  const { rowCount } = await pool.query(
    `UPDATE project p SET setup_command = $3, check_command = $4, auto_review = $5, instructions = $6
     WHERE p.id = $2 AND ${IS_OWNER}`,
    [
      ...[personId, projectId, tidyText(setupCommand)],
      ...[tidyText(checkCommand), autoReview],
      tidyText(instructions).trim(),
    ],
  );
  if (!rowCount) throw new ProjectNotFound();
}

export async function disconnectProject(
  pool: Pool,
  personId: string,
  id: string,
): Promise<void> {
  const { rowCount } = await pool.query(
    `DELETE FROM project p WHERE p.id = $2 AND ${IS_OWNER}`,
    [personId, id],
  );
  if (!rowCount) throw new ProjectNotFound();
}

/** Asks a runner to open the project in a sandbox, unless that is already waiting or under way. */
export async function requestCheckout(
  pool: Pool,
  personId: string,
  id: string,
): Promise<void> {
  const { rowCount } = await pool.query(
    `SELECT FROM project p WHERE p.id = $2 AND ${IS_MEMBER}`,
    [personId, id],
  );
  if (!rowCount) throw new ProjectNotFound();
  await pool.query(
    `INSERT INTO checkout (project_id) SELECT id FROM project WHERE id = $1
     ON CONFLICT (project_id) WHERE status IN ('queued', 'running') DO NOTHING`,
    [id],
  );
}

export interface CheckoutJob extends Repository {
  id: string;
  setupCommand: string;
}

/** For runners. Takes the oldest waiting checkout, or returns null. Two runners never get the same one. */
export async function claimCheckout(
  pool: Pool,
  runnerId: string,
): Promise<CheckoutJob | null> {
  // A runner that crashed cannot report back. Its work must not stay "running" for ever.
  await pool.query(
    `UPDATE checkout SET status = 'failed', problem = 'The runner stopped. Try again.', finished_at = now()
     WHERE status = 'running' AND NOT EXISTS (
       SELECT FROM runner r WHERE r.id = runner_id AND r.last_seen_at > now() - interval '1 minute')`,
  );
  const { rows } = await pool.query<CheckoutJob>(
    `UPDATE checkout c SET status = 'running', runner_id = $1, started_at = now()
     FROM project p
     WHERE p.id = c.project_id AND c.id = (
       SELECT id FROM checkout WHERE status = 'queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING c.id, p.github_id::float8 AS "githubId", p.installation_id::float8 AS "installationId",
       p.full_name AS "fullName", p.default_branch AS "defaultBranch", p.setup_command AS "setupCommand"`,
    [runnerId],
  );
  return rows[0] ?? null;
}

export async function finishCheckout(
  pool: Pool,
  id: string,
  result: Checkout,
): Promise<void> {
  await pool.query(
    `UPDATE checkout SET status = $2, commit_sha = $3, output = $4, problem = $5, finished_at = now()
     WHERE id = $1 AND status = 'running'`,
    [
      id,
      result.status,
      result.commit,
      result.output.replaceAll("\0", "\uFFFD").toWellFormed(),
      result.problem,
    ],
  );
}
