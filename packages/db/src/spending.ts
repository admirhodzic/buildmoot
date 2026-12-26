import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Spending } from "@buildmoot/shared";
import type { Pool, Transaction } from "./index.ts";
import { ProjectNotFound } from "./projects.ts";

const VERSION = 1;

/** Encrypts the keys of workspaces. Each opens only for the workspace and provider it was made for. */
export interface Vault {
  close(workspaceId: string, provider: string, key: string): Buffer;
  /** Throws if the server's secret has changed, or if the bytes were changed or moved. */
  open(workspaceId: string, provider: string, encrypted: Buffer): string;
}

/** `secret` is 32 random bytes in base64. Returns null when the server has none. */
export function createVault(secret: string | undefined): Vault | null {
  if (!secret) return null;
  const master = Buffer.from(secret, "base64");
  if (master.length !== 32)
    throw new Error(
      "KEY_ENCRYPTION_KEY must be 32 bytes in base64. Create one with: npm run create-encryption-key",
    );
  const context = (workspaceId: string, provider: string) =>
    Buffer.from(`${VERSION}:${provider}:${workspaceId}`);
  return {
    close(workspaceId, provider, key) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", master, iv);
      cipher.setAAD(context(workspaceId, provider));
      const text = Buffer.concat([cipher.update(key, "utf8"), cipher.final()]);
      return Buffer.concat([Buffer.of(VERSION), iv, cipher.getAuthTag(), text]);
    },
    open(workspaceId, provider, encrypted) {
      const options = { authTagLength: 16 };
      const iv = encrypted.subarray(1, 13);
      const decipher = createDecipheriv("aes-256-gcm", master, iv, options);
      decipher.setAAD(context(workspaceId, provider));
      decipher.setAuthTag(encrypted.subarray(13, 29));
      const text = decipher.update(encrypted.subarray(29));
      return Buffer.concat([text, decipher.final()]).toString("utf8");
    },
  };
}

const OWNER =
  "SELECT workspace_id FROM member WHERE workspace_id = $1 AND person_id = $2 AND role = 'owner'";

/** Throws ProjectNotFound unless this person owns the workspace. */
export async function requireOwner(
  pool: Pool,
  personId: string,
  workspaceId: string,
): Promise<void> {
  const { rowCount } = await pool.query(OWNER, [workspaceId, personId]);
  if (!rowCount) throw new ProjectNotFound();
}

export async function readSpending(
  pool: Pool,
  personId: string,
  workspaceId: string,
): Promise<Omit<Spending, "canStoreKeys">> {
  const { rows } = await pool.query<Omit<Spending, "canStoreKeys">>(
    `SELECT w.run_limit_micros AS "runLimit",
       (SELECT coalesce(json_agg(json_build_object('provider', k.provider, 'hint', k.hint,
          'addedBy', p.login, 'addedAt', k.added_at) ORDER BY k.provider), '[]')
        FROM provider_key k JOIN person p ON p.id = k.added_by WHERE k.workspace_id = w.id) AS keys
     FROM workspace w JOIN member m ON m.workspace_id = w.id
     WHERE w.id = $1 AND m.person_id = $2`,
    [workspaceId, personId],
  );
  if (!rows[0]) throw new ProjectNotFound();
  return rows[0];
}

/** Stores a workspace's key for a provider, in place of the one it had. Only for owners. */
export async function saveKey(
  pool: Pool | Transaction,
  vault: Vault,
  personId: string,
  workspaceId: string,
  provider: string,
  key: string,
): Promise<void> {
  const { rowCount } = await pool.query(
    `INSERT INTO provider_key (workspace_id, provider, encrypted, hint, added_by)
     SELECT workspace_id, $5, $3, $4, $2 FROM (${OWNER}) AS owned
     ON CONFLICT (workspace_id, provider) DO UPDATE
     SET encrypted = excluded.encrypted, hint = excluded.hint, added_by = excluded.added_by, added_at = now()`,
    [
      workspaceId,
      personId,
      vault.close(workspaceId, provider, key),
      key.slice(-4),
      provider,
    ],
  );
  if (!rowCount) throw new ProjectNotFound();
}

export async function removeKey(
  pool: Pool,
  personId: string,
  workspaceId: string,
  provider: string,
): Promise<void> {
  await requireOwner(pool, personId, workspaceId);
  await pool.query(
    `DELETE FROM provider_key WHERE provider = $3 AND workspace_id IN (${OWNER})`,
    [workspaceId, personId, provider],
  );
}

/** Changes what each new run may cost. Only for owners. */
export async function setRunLimit(
  pool: Pool,
  personId: string,
  workspaceId: string,
  limit: number,
): Promise<void> {
  const { rowCount } = await pool.query(
    `UPDATE workspace SET run_limit_micros = $3 WHERE id IN (${OWNER})`,
    [workspaceId, personId, limit],
  );
  if (!rowCount) throw new ProjectNotFound();
}

/** For runners. The key that this run's agent needs. Returns null if the workspace has none, and throws if this server cannot open it. */
export async function openKey(
  pool: Pool,
  vault: Vault,
  runId: string,
): Promise<string | null> {
  const { rows } = await pool.query<{
    workspace_id: string;
    provider: string;
    encrypted: Buffer;
  }>(
    `SELECT workspace_id, k.provider, encrypted FROM run r JOIN session s ON s.id = r.session_id
     JOIN provider_key k USING (workspace_id) WHERE r.id = $1 AND k.provider = r.provider`,
    [runId],
  );
  if (!rows[0]) return null;
  const { workspace_id: workspaceId, provider, encrypted } = rows[0];
  return vault.open(workspaceId, provider, encrypted);
}
