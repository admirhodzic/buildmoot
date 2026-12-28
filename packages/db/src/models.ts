import {
  openProvider,
  type ModelSettings,
  type OpenModel,
  type Role,
} from "@buildmoot/shared";
import { SettingsProblem } from "./agents.ts";
import { clean } from "./events.ts";
import { transaction, type Pool, type Transaction } from "./index.ts";
import { ProjectNotFound } from "./projects.ts";
import { checkRole, requireRole } from "./roles.ts";
import { saveKey, type Vault } from "./spending.ts";

/** What there is to know about open-weight model `o`, as JSON. Its key is not part of it. */
export const OPEN_MODEL = `json_build_object('id', o.id, 'name', o.name, 'url', o.url, 'model', o.model,
  'host', o.host, 'context', o.context,
  'prices', json_build_object('input', o.input_price, 'cached', o.cached_price, 'output', o.output_price))`;

/** The open-weight models of a workspace, oldest first. Empty for anyone who is not a member. */
export async function listModels(
  pool: Pool,
  personId: string,
  workspaceId: string,
): Promise<OpenModel[]> {
  const { rows } = await pool.query<{ model: OpenModel }>(
    `SELECT ${OPEN_MODEL} AS model FROM open_model o JOIN member m USING (workspace_id)
     WHERE workspace_id = $1 AND m.person_id = $2 ORDER BY o.created_at, o.id`,
    [workspaceId, personId],
  );
  return rows.map((r) => r.model);
}

const columns = ({ prices, ...m }: ModelSettings) => [
  ...[clean(m.name).trim(), m.url, clean(m.model).trim(), m.host],
  ...[prices.input, prices.cached, prices.output, m.context],
];

/** An admin adds a model with its key. Returns its id. */
export async function createModel(
  pool: Pool,
  vault: Vault,
  adminId: string,
  workspaceId: string,
  settings: ModelSettings,
  key: string,
): Promise<string> {
  await requireRole(pool, adminId, workspaceId, "admin");
  return transaction(pool, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO open_model (workspace_id, name, url, model, host, input_price, cached_price, output_price, context, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp()) RETURNING id`,
      [workspaceId, ...columns(settings)],
    );
    const { id } = rows[0]!;
    const provider = openProvider(id);
    await saveKey(client, vault, adminId, workspaceId, provider, key);
    return id;
  });
}

/** Whether a changed model needs its key again. Otherwise a key could be sent to someone else's address. */
export const needsKey = (before: ModelSettings, after: ModelSettings) =>
  before.url !== after.url ||
  before.model !== after.model ||
  before.host !== after.host;

/** Finds a model for an admin of its workspace. */
export async function findModel(
  pool: Pool | Transaction,
  adminId: string,
  modelId: string,
): Promise<OpenModel & { workspaceId: string }> {
  const { rows } = await pool.query<{
    model: OpenModel;
    workspaceId: string;
    role: Role;
  }>(
    `SELECT ${OPEN_MODEL} AS model, workspace_id AS "workspaceId", m.role FROM open_model o JOIN member m USING (workspace_id)
     WHERE o.id = $1 AND m.person_id = $2`,
    [modelId, adminId],
  );
  if (!rows[0]) throw new ProjectNotFound();
  checkRole(rows[0].role, "admin");
  return { ...rows[0].model, workspaceId: rows[0].workspaceId };
}

/** An admin replaces a model's settings, and its key if there is a new one. */
export function changeModel(
  pool: Pool,
  vault: Vault | null,
  adminId: string,
  modelId: string,
  settings: ModelSettings,
  key: string | null,
): Promise<void> {
  return transaction(pool, async (client) => {
    // Waits for anyone who changes it at the same moment.
    await client.query("SELECT FROM open_model WHERE id = $1 FOR UPDATE", [
      modelId,
    ]);
    const before = await findModel(client, adminId, modelId);
    if (!key && needsKey(before, settings))
      throw new SettingsProblem("Enter the key for this address again.");
    await client.query(
      `UPDATE open_model SET name = $2, url = $3, model = $4, host = $5,
         input_price = $6, cached_price = $7, output_price = $8, context = $9 WHERE id = $1`,
      [modelId, ...columns(settings)],
    );
    if (!key) return;
    const about = [before.workspaceId, openProvider(modelId)] as const;
    await saveKey(client, vault!, adminId, ...about, key);
  });
}

/** An admin removes a model that no agent uses any more, together with its key. */
export function removeModel(
  pool: Pool,
  adminId: string,
  modelId: string,
): Promise<void> {
  return transaction(pool, async (client) => {
    await client.query("SELECT FROM open_model WHERE id = $1 FOR UPDATE", [
      modelId,
    ]);
    const { name } = await findModel(client, adminId, modelId);
    const provider = openProvider(modelId);
    const { rows } = await client.query<{ name: string }>(
      "SELECT name FROM agent WHERE provider = $1 AND removed_at IS NULL ORDER BY created_at LIMIT 1",
      [provider],
    );
    if (rows[0])
      throw new SettingsProblem(
        `${rows[0].name} uses ${name}. Give that agent another model or remove it first.`,
      );
    await client.query("DELETE FROM provider_key WHERE provider = $1", [
      provider,
    ]);
    await client.query("DELETE FROM open_model WHERE id = $1", [modelId]);
  });
}
