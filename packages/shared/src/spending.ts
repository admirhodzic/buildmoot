/** What `GET /api/workspaces/:id/spending` returns. Money is in millionths of a US dollar. */
export interface Spending {
  /** The workspace's Anthropic key. Nobody can read it back, only its last characters. */
  key: { hint: string; addedBy: string; addedAt: string } | null;
  runLimit: number;
  /** Whether this server is set up to store keys. */
  canStoreKeys: boolean;
}

export const MIN_RUN_LIMIT = 10_000;
export const MAX_RUN_LIMIT = 1_000_000_000;

export const dollars = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;
