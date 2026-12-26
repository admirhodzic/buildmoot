/** An open-weight model, or any other that has an address of its own. */
export interface ModelSettings {
  /** What people call it. */
  name: string;
  /** Where its API begins, such as https://openrouter.ai/api/v1. It has to work like OpenAI's Chat Completions. */
  url: string;
  /** What that API calls it. */
  model: string;
  /** The one company that OpenRouter should send requests to, so that the price is known. Null elsewhere. */
  host: string | null;
  /** Millionths of a dollar for a million tokens. */
  prices: { input: number; cached: number; output: number };
  /** How many tokens it can read at once. */
  context: number;
}

/** `GET /api/workspaces/:id/models` returns all, oldest first. */
export interface OpenModel extends ModelSettings {
  id: string;
}

/**
 * The models that did the same tests as Claude and Codex: a task, messages during a run, stopping,
 * instructions that contradict each other, limits and a wrong key. See `apps/runner/src/opencode.e2e.ts`.
 */
export const TESTED_MODELS: ModelSettings[] = [
  {
    ...{ name: "GLM-5.4", model: "z-ai/glm-5.4" },
    ...{ url: "https://openrouter.ai/api/v1", host: "parasail/fp8" },
    prices: { input: 1_400_000, cached: 260_000, output: 4_400_000 },
    context: 200_000,
  },
  {
    name: "DeepSeek V4.1 Flash",
    model: "deepseek/deepseek-v4.1-flash-1214",
    ...{ url: "https://openrouter.ai/api/v1", host: "parasail/fp8" },
    prices: { input: 75_000, cached: 2_000, output: 300_000 },
    context: 200_000,
  },
];

/** The same model elsewhere can work differently, so its address counts too. */
export const isTested = ({ url, model, host }: ModelSettings): boolean =>
  TESTED_MODELS.some(
    (t) => t.url === url && t.model === model && t.host === host,
  );

/** Whether an address is OpenRouter's, which passes requests on to many companies. */
export const isOpenRouter = (url: string): boolean =>
  URL.parse(url)?.host === "openrouter.ai";

/** What the server's operator decided about the addresses of models. See `.env.example`. */
export function networkOf(env: Record<string, string | undefined>): {
  privateHosts: string[];
  blocked: string[];
} {
  const list = (text = "") => text.split(/[\s,]+/).filter(Boolean);
  return {
    privateHosts: list(env.PRIVATE_MODEL_HOSTS),
    blocked: list(env.BLOCKED_NETWORKS),
  };
}

export const MAX_PRICE = 1_000_000_000;
export const MIN_CONTEXT = 16_000;
export const MAX_CONTEXT = 10_000_000;

/**
 * Returns the address without what does not belong to it, or null if it cannot be one. Whether it is
 * in a private network shows only when something connects to it. See `sandbox/addresses.mjs`.
 */
export function tidyAddress(text: string): string | null {
  const url = URL.parse(text.trim());
  if (!url || !/^https?:$/.test(url.protocol)) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return url.origin + url.pathname.replace(/\/+$/, "");
}
