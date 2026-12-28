import {
  isOpen,
  kindOf,
  openModelId,
  PROVIDERS,
  type AgentSettings,
  type Role,
  type WorkspaceAgent,
} from "@buildmoot/shared";
import { transaction, type Pool, type Transaction } from "./index.ts";
import { ProjectNotFound } from "./projects.ts";
import type { RunningAgent } from "./runs.ts";
import { checkRole, requireRole } from "./roles.ts";
import { clean } from "./events.ts";

/** Why settings cannot be saved like this, in words for people. */
export class SettingsProblem extends Error {}

/** Adds an agent to a workspace. Fails if the workspace has one with this name. */
export async function addAgent(
  client: Pool | Transaction,
  workspaceId: string,
  agent: Pick<RunningAgent, "name" | "kind" | "provider"> &
    Partial<Pick<RunningAgent, "model" | "instructions">>,
): Promise<string> {
  const { name, kind, provider, model = null, instructions = "" } = agent;
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO agent (workspace_id, name, kind, provider, model, instructions, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp()) RETURNING id`,
    [workspaceId, name, kind, provider, model, instructions],
  );
  return rows[0]!.id;
}

/** The agents of a workspace, oldest first. Empty for anyone who is not a member. */
export async function listAgents(
  pool: Pool,
  personId: string,
  workspaceId: string,
): Promise<WorkspaceAgent[]> {
  const { rows } = await pool.query<WorkspaceAgent>(
    `SELECT a.id, a.name, a.provider, a.model, a.instructions, a.limit_micros AS "limit",
       a.read_only AS "isReadOnly", a.paused AS "isPaused" FROM agent a JOIN member m USING (workspace_id)
     WHERE workspace_id = $1 AND m.person_id = $2 AND a.removed_at IS NULL ORDER BY a.created_at, a.id`,
    [workspaceId, personId],
  );
  return rows;
}

/** An admin adds an agent. Returns its id. */
export async function createAgent(
  pool: Pool,
  adminId: string,
  workspaceId: string,
  settings: AgentSettings,
): Promise<string> {
  await requireRole(pool, adminId, workspaceId, "admin");
  return transaction(pool, async (client) => {
    const values = await check(client, workspaceId, settings);
    const { rows } = await client
      .query<{ id: string }>(
        `INSERT INTO agent (workspace_id, name, kind, provider, model, instructions, limit_micros, read_only, paused, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp()) RETURNING id`,
        [workspaceId, ...values],
      )
      .catch(explain(settings.name));
    return rows[0]!.id;
  });
}

/** An admin replaces an agent's settings. Runs that were asked for already keep the ones they had. */
export function changeAgent(
  pool: Pool,
  adminId: string,
  agentId: string,
  settings: AgentSettings,
): Promise<void> {
  return transaction(pool, async (client) => {
    const workspaceId = await lock(client, adminId, agentId);
    const values = await check(client, workspaceId, settings);
    await client
      .query(
        `UPDATE agent SET name = $2, kind = $3, provider = $4, model = $5, instructions = $6,
           limit_micros = $7, read_only = $8, paused = $9 WHERE id = $1`,
        [agentId, ...values],
      )
      .catch(explain(settings.name));
  });
}

/** An admin removes an agent that has no work under way. What it did stays, with its name. */
export function removeAgent(
  pool: Pool,
  adminId: string,
  agentId: string,
): Promise<void> {
  return transaction(pool, async (client) => {
    await lock(client, adminId, agentId);
    const { rows } = await client.query<{ name: string; busy: boolean }>(
      `SELECT name, EXISTS (SELECT FROM run WHERE agent_id = a.id AND status IN ('queued', 'running')) AS busy
       FROM agent a WHERE id = $1`,
      [agentId],
    );
    const { name, busy } = rows[0]!;
    if (busy)
      throw new SettingsProblem(
        `${name} still has work under way. Stop it or let it finish first. You can pause ${name}, so that it takes nothing new.`,
      );
    await client.query("UPDATE agent SET removed_at = now() WHERE id = $1", [
      agentId,
    ]);
  });
}

/** Returns the agent's workspace. No new run can begin with it before the transaction ends. */
async function lock(
  client: Transaction,
  adminId: string,
  agentId: string,
): Promise<string> {
  const { rows } = await client.query<{ workspace_id: string; role: Role }>(
    `SELECT a.workspace_id, m.role FROM agent a JOIN member m USING (workspace_id)
     WHERE a.id = $1 AND m.person_id = $2 AND a.removed_at IS NULL FOR UPDATE OF a`,
    [agentId, adminId],
  );
  if (!rows[0]) throw new ProjectNotFound();
  checkRole(rows[0].role, "admin");
  return rows[0].workspace_id;
}

/** Returns the values of the columns, from the name on. */
async function check(
  client: Transaction,
  workspaceId: string,
  settings: AgentSettings,
): Promise<unknown[]> {
  const { name, provider, model, instructions, limit } = settings;
  if (isOpen(provider)) {
    // Locked, so that nobody removes the model at the same moment.
    const { rowCount } = await client.query(
      "SELECT FROM open_model WHERE id::text = $1 AND workspace_id = $2 FOR SHARE",
      [openModelId(provider), workspaceId],
    );
    if (!rowCount)
      throw new SettingsProblem("This model is not in the workspace any more.");
    if (model) throw new SettingsProblem("This model cannot be changed here.");
  } else if (
    !PROVIDERS[provider] ||
    (model && !PROVIDERS[provider].models.some((m) => m.id === model))
  )
    throw new SettingsProblem("Buildmoot does not know this model.");
  return [
    ...[name, kindOf(provider), provider, model, clean(instructions).trim()],
    ...[limit, settings.isReadOnly, settings.isPaused],
  ];
}

const explain = (name: string) => (error: unknown) => {
  if ((error as { code?: string }).code === "23505")
    throw new SettingsProblem(`Another agent is called ${name} already.`);
  throw error;
};
