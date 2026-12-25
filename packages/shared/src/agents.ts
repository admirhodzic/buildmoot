/** An agent that people in a workspace can give work to. `GET /api/workspaces/:id/agents` returns all. */
export interface Agent {
  id: string;
  /** What people mention. Unique in the workspace, whatever the case of its letters. */
  name: string;
  /** Whose model it uses, and so which of the workspace's keys. */
  provider: string;
}

/** Runs from before there were several agents were its work. */
export const FIRST_AGENT = {
  name: "Claude",
  kind: "claude",
  provider: "anthropic",
};
/** What a new workspace starts with. */
export const FIRST_AGENTS = [
  FIRST_AGENT,
  { name: "Codex", kind: "codex", provider: "openai" },
];

/** A company whose models agents use, with an API that workspaces have their own keys for. */
export interface Provider {
  name: string;
  /** Where its API is, unless the server's settings say otherwise. */
  url: string;
  /** How its keys begin. */
  keyStart: string;
}

/**
 * Add new providers here, in `apps/server/src/keys.ts` (how to check a key) and in
 * `sandbox/providers` (what the proxy lets through, and what it costs).
 */
export const PROVIDERS: Record<string, Provider> = {
  anthropic: {
    name: "Anthropic",
    url: "https://api.anthropic.com",
    keyStart: "sk-ant-",
  },
  openai: {
    name: "OpenAI",
    url: "https://api.openai.com",
    keyStart: "sk-",
  },
};

/** The provider that a key seems to be for, so that no provider gets another one's key. */
export const providerOfKey = (key: string): string | undefined =>
  Object.entries(PROVIDERS)
    .filter(([, { keyStart }]) => key.startsWith(keyStart))
    .sort(([, a], [, b]) => b.keyStart.length - a.keyStart.length)[0]?.[0];

export const providerName = (provider: string): string =>
  PROVIDERS[provider]?.name ?? provider;

/** Such as "an Anthropic key". */
export function aKeyOf(provider: string): string {
  const name = providerName(provider);
  return `${/^[aeiou]/i.test(name) ? "an" : "a"} ${name} key`;
}

/** Settings such as ANTHROPIC_URL replace a provider's address, for example in tests. */
export function providerUrl(
  provider: string,
  env: Record<string, string | undefined>,
): string {
  const url = env[`${provider.toUpperCase()}_URL`] || PROVIDERS[provider]?.url;
  if (!url) throw new Error(`The provider ${provider} is not known`);
  return url;
}
