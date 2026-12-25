/** What `GET /api/workspaces/:id/spending` returns. Money is in millionths of a US dollar. */
export interface Spending {
  /** The workspace's keys, one for each provider at most. Nobody can read them back, only their last characters. */
  keys: { provider: string; hint: string; addedBy: string; addedAt: string }[];
  runLimit: number;
  /** Whether this server is set up to store keys. */
  canStoreKeys: boolean;
}

export const MIN_RUN_LIMIT = 10_000;
export const MAX_RUN_LIMIT = 1_000_000_000;

export const dollars = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;
