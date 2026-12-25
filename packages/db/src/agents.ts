import type { Agent } from "@buildmoot/shared";
import type { Pool, Transaction } from "./index.ts";
import type { RunningAgent } from "./runs.ts";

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
): Promise<Agent[]> {
  const { rows } = await pool.query<Agent>(
    `SELECT a.id, a.name, a.provider FROM agent a JOIN member m USING (workspace_id)
     WHERE workspace_id = $1 AND m.person_id = $2 ORDER BY a.created_at, a.id`,
    [workspaceId, personId],
  );
  return rows;
}
