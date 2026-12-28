/** An agent that people in a workspace can give work to. */
export interface Agent {
  id: string;
  /** What people mention. Unique in the workspace, whatever the case of its letters. */
  name: string;
  /** Whose model it uses, and so which of the workspace's keys. */
  provider: string;
  /** It takes no new work until an admin resumes it. */
  isPaused: boolean;
  /** It answers, plans and reviews. Nothing that it changes is saved. */
  isReadOnly: boolean;
}

/** What admins decide about an agent. A change affects only the work that people ask for after it. */
export interface AgentSettings extends Omit<Agent, "id"> {
  /** Null for the provider's standard model, which the server's operator chose. */
  model: string | null;
  instructions: string;
  /** What each of its runs may cost, in millionths of a dollar. Null for the workspace's limit. */
  limit: number | null;
}
/** `GET /api/workspaces/:id/agents` returns all, oldest first. */
export type WorkspaceAgent = Agent & AgentSettings;

/** One word, because people mention it. */
export const AGENT_NAME = "^[A-Za-z][A-Za-z0-9_-]{0,29}$";
export const MAX_INSTRUCTIONS = 20_000;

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
  /** The program that works with its models, as the runner knows it, and what people call that. */
  kind: string;
  program: string;
  /** The models that admins can choose, with the price of a million tokens in dollars: read, written. */
  models: { id: string; name: string; price: [number, number] }[];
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
    kind: "claude",
    program: "Claude Code",
    models: [
      { id: "claude-fable-5-2", name: "Claude Fable 5.2", price: [8, 40] },
      { id: "claude-opus-5-6", name: "Claude Opus 5.6", price: [4, 20] },
      { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", price: [2, 10] },
      { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", price: [0.1, 0.5] },
    ],
  },
  openai: {
    name: "OpenAI",
    url: "https://api.openai.com",
    keyStart: "sk-",
    kind: "codex",
    program: "Codex",
    models: [
      { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", price: [8, 40] },
      { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", price: [2, 10] },
      { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", price: [1, 5] },
      { id: "gpt-6-luna", name: "GPT-6 Luna", price: [0.1, 0.5] },
    ],
  },
};

/** The provider that a key seems to be for, so that no provider gets another one's key. */
export const providerOfKey = (key: string): string | undefined =>
  Object.entries(PROVIDERS)
    .filter(([, { keyStart }]) => key.startsWith(keyStart))
    .sort(([, a], [, b]) => b.keyStart.length - a.keyStart.length)[0]?.[0];

/** Open-weight models have no provider of their own. See `models.ts`. */
export const providerName = (provider: string): string =>
  isOpen(provider) ? "its model" : (PROVIDERS[provider]?.name ?? provider);

/** Such as "an Anthropic key". */
export function aKeyOf(provider: string): string {
  if (isOpen(provider)) return "a key for its model";
  const name = providerName(provider);
  return `${/^[aeiou]/i.test(name) ? "an" : "a"} ${name} key`;
}

const OPEN = "open:";
/** Whether this stands for an open-weight model that the workspace added. */
export const isOpen = (provider: string): boolean => provider.startsWith(OPEN);
export const openProvider = (modelId: string): string => OPEN + modelId;
/** The id of the model that a provider stands for. */
export const openModelId = (provider: string): string | null =>
  isOpen(provider) ? provider.slice(OPEN.length) : null;

/** The program that works with a provider's models. */
export const kindOf = (provider: string): string | undefined =>
  isOpen(provider) ? "opencode" : PROVIDERS[provider]?.kind;

/** Settings such as ANTHROPIC_URL replace a provider's address, for example in tests. */
export function providerUrl(
  provider: string,
  env: Record<string, string | undefined>,
): string {
  const url = env[`${provider.toUpperCase()}_URL`] || PROVIDERS[provider]?.url;
  if (!url) throw new Error(`The provider ${provider} is not known`);
  return url;
}
