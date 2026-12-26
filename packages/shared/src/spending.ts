/** What `GET /api/workspaces/:id/spending` returns. Money is in millionths of a US dollar. */
export interface Spending {
  /** The workspace's keys, one for each provider at most. Nobody can read them back, only their last characters. */
  keys: { provider: string; hint: string; addedBy: string; addedAt: string }[];
  runLimit: number;
  /** Whether this server is set up to store keys. */
  canStoreKeys: boolean;
}

export const MIN_RUN_LIMIT = 1000;
export const MAX_RUN_LIMIT = 1_000_000_000;
/** Limits are whole tenths of a cent. */
export const LIMIT_STEP = 1000;

/** Small amounts get up to four decimals, because some models do a whole task for less than a cent. */
export function dollars(micros: number): string {
  const digits = micros > 0 && micros < 100_000 ? 4 : 2;
  const amount = Math.max(micros / 1e6, digits === 4 ? 0.0001 : 0);
  return `$${amount.toFixed(digits).replace(/(\.\d\d\d*?)0+$/, "$1")}`;
}
