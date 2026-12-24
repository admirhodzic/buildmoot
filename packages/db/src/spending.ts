import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Spending } from "@buildmoot/shared";
import type { Pool } from "./index.ts";
import { ProjectNotFound } from "./projects.ts";

const PROVIDER = "anthropic";
const VERSION = 1;

/** Encrypts the keys of workspaces. Each encrypted key opens only for the workspace it was made for. */
export interface Vault {
  close(workspaceId: string, key: string): Buffer;
  /** Throws if the server's secret has changed, or if the bytes were changed or moved. */
  open(workspaceId: string, encrypted: Buffer): string;
}

/** `secret` is 32 random bytes in base64. Returns null when the server has none. */
export function createVault(secret: string | undefined): Vault | null {
  if (!secret) return null;
  const master = Buffer.from(secret, "base64");
  if (master.length !== 32)
    throw new Error(
      "KEY_ENCRYPTION_KEY must be 32 bytes in base64. Create one with: npm run create-encryption-key",
    );
  const context = (workspaceId: string) =>
    Buffer.from(`${VERSION}:${PROVIDER}:${workspaceId}`);
  return {
    close(workspaceId, key) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", master, iv);
      cipher.setAAD(context(workspaceId));
      const text = Buffer.concat([cipher.update(key, "utf8"), cipher.final()]);
      return Buffer.concat([Buffer.of(VERSION), iv, cipher.getAuthTag(), text]);
    },
    open(workspaceId, encrypted) {
      const options = { authTagLength: 16 };
      const iv = encrypted.subarray(1, 13);
      const decipher = createDecipheriv("aes-256-gcm", master, iv, options);
      decipher.setAAD(context(workspaceId));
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
       (SELECT json_build_object('hint', k.hint, 'addedBy', p.login, 'addedAt', k.added_at)
        FROM provider_key k JOIN person p ON p.id = k.added_by
        WHERE k.workspace_id = w.id AND k.provider = '${PROVIDER}') AS key
     FROM workspace w JOIN member m ON m.workspace_id = w.id
     WHERE w.id = $1 AND m.person_id = $2`,
    [workspaceId, personId],
  );
  if (!rows[0]) throw new ProjectNotFound();
  return rows[0];
}

/** Stores a workspace's key, in place of the one it had. Only for owners. */
export async function saveKey(
  pool: Pool,
  vault: Vault,
  personId: string,
  workspaceId: string,
  key: string,
): Promise<void> {
  const { rowCount } = await pool.query(
    `INSERT INTO provider_key (workspace_id, provider, encrypted, hint, added_by)
     SELECT workspace_id, '${PROVIDER}', $3, $4, $2 FROM (${OWNER}) AS owned
     ON CONFLICT (workspace_id, provider) DO UPDATE
     SET encrypted = excluded.encrypted, hint = excluded.hint, added_by = excluded.added_by, added_at = now()`,
    [workspaceId, personId, vault.close(workspaceId, key), key.slice(-4)],
  );
  if (!rowCount) throw new ProjectNotFound();
}

export async function removeKey(
  pool: Pool,
  personId: string,
  workspaceId: string,
): Promise<void> {
  await requireOwner(pool, personId, workspaceId);
  await pool.query(
    `DELETE FROM provider_key WHERE provider = '${PROVIDER}' AND workspace_id IN (${OWNER})`,
    [workspaceId, personId],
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

/** For runners. Returns null if the workspace has no key, and throws if this server cannot open it. */
export async function openKey(
  pool: Pool,
  vault: Vault,
  runId: string,
): Promise<string | null> {
  const { rows } = await pool.query<{
    workspace_id: string;
    encrypted: Buffer;
  }>(
    `SELECT workspace_id, encrypted FROM run r JOIN session s ON s.id = r.session_id
     JOIN provider_key k USING (workspace_id) WHERE r.id = $1 AND k.provider = '${PROVIDER}'`,
    [runId],
  );
  return rows[0] ? vault.open(rows[0].workspace_id, rows[0].encrypted) : null;
}
