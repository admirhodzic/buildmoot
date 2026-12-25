// What the proxy needs to know about Anthropic's API: which requests are allowed, and what they cost.
// Every file in this folder exports the same things for another provider.
import { StringDecoder } from "node:string_decoder";

const MESSAGES = "/v1/messages";
const FIELDS = new Set(
  `cache_control compaction context_management diagnostics max_tokens messages metadata model
  output_config output_format service_tier stop_sequences stream system temperature thinking
  tool_choice tools top_k top_p`.split(/\s+/),
);
/** Tools that the agent runs in its sandbox. Anthropic runs the others, such as web search. */
const LOCAL_TOOL =
  /^(custom|(bash|text_editor|memory|computer|computer_toolset|browser_toolset|wait)_\d{8}|tool_search_tool_(bm25|regex)(_\d{8})?)$/;
export const name = "Anthropic";
/** The parts of the API that the agent may use, and whether each costs money. */
export const paths = { [MESSAGES]: true, "/v1/messages/count_tokens": false };

/** What the agent sent as its key, which is the run's token. */
export const tokenOf = (headers) =>
  headers["x-api-key"] ?? headers.authorization?.replace(/^Bearer /i, "");
export const authorize = (key) => ({ "x-api-key": key });
/** Which of the agent's headers go along. */
export const HEADERS =
  /^(accept|user-agent|x-app|anthropic-(version|beta)|x-stainless-.*)$/;

/** Claude Code does not repeat a request that was refused with this status. */
export const LIMIT_STATUS = 400;
export const errorOf = (message) => ({
  type: "error",
  error: { type: "invalid_request_error", message },
});

// Dollars per million tokens, which is the same as millionths of a dollar per token:
// input, input read from the cache, output. Writing to the cache costs 1.25 times the input price for
// five minutes, and twice the input price for an hour.
// From https://platform.claude.com/docs/en/about-claude/pricing on 2026-12-24. A model that is not
// listed cannot be used, because its cost could not be counted.
const PRICES = {
  "claude-fable-5-2": [8, 0.2, 40],
  "claude-mythos-5-2": [8, 0.2, 40],
  "claude-fable-5-1": [10, 0.25, 50],
  "claude-mythos-5-1": [10, 0.25, 50],
  "claude-fable-5": [10, 1, 50],
  "claude-mythos-5": [10, 1, 50],
  "claude-opus-5-6": [4, 0.2, 20],
  "claude-opus-5-5": [4, 0.2, 20],
  "claude-opus-5": [5, 0.5, 25],
  "claude-opus-4-8": [5, 0.5, 25],
  "claude-opus-4-7": [5, 0.5, 25],
  "claude-opus-4-6": [5, 0.5, 25],
  "claude-opus-4-5": [5, 0.5, 25],
  "claude-sonnet-5-6": [2, 0.1, 10],
  "claude-sonnet-5-5": [2, 0.1, 10],
  "claude-sonnet-5": [2, 0.2, 10],
  "claude-sonnet-4-6": [3, 0.3, 15],
  "claude-haiku-5-5": [0.1, 0.01, 0.5],
  "claude-haiku-4-5": [1, 0.1, 5],
};
/** Prices of requests whose whole prompt is over 100,000 tokens, where they differ. */
const LONG_PRICES = { "claude-haiku-5-5": [0.5, 0.05, 2.5] };

const nameOf = (model) => String(model).replace(/-\d{8}$/, ""); // some names end with a date
const hasPrice = (model) => Object.hasOwn(PRICES, nameOf(model));

function costOfPart(model, usage) {
  const input = usage.input_tokens ?? 0;
  const read = usage.cache_read_input_tokens ?? 0;
  const written = usage.cache_creation_input_tokens ?? 0;
  const forMinutes = usage.cache_creation?.ephemeral_5m_input_tokens ?? 0;
  const forAnHour = Math.max(0, written - forMinutes); // also when Anthropic does not say which
  const name = nameOf(model);
  const isLong = input + read + written > 100_000;
  const [inputPrice, readPrice, outputPrice] =
    (isLong && LONG_PRICES[name]) || PRICES[name];
  return (
    (input + forMinutes * 1.25 + forAnHour * 2) * inputPrice +
    read * readPrice +
    (usage.output_tokens ?? 0) * outputPrice
  );
}

/** The cost of one request in millionths of a dollar, from the usage that Anthropic reported. */
function costOf(model, usage) {
  // Summaries that Anthropic makes along the way are only in `iterations`, not in the totals.
  const parts = (usage.iterations ?? []).map((part) =>
    costOfPart(hasPrice(part.model) ? part.model : model, part),
  );
  const cost = Math.max(
    costOfPart(model, usage),
    parts.reduce((sum, part) => sum + part, 0),
  );
  // An organization can choose to have all its requests handled in the US.
  return cost * (usage.inference_geo === "us" ? 1.1 : 1);
}

/** Follows one request from before it is sent, when its cost can only be guessed. */
export function meter({ model, max_tokens }, bytes) {
  const started = performance.now();
  const maxOutput = Math.max(0, Number(max_tokens) || 0);
  let usage = { input_tokens: Math.ceil(bytes / 3) };
  let answered = false;
  let complete = false;
  let rest = "";
  const decoder = new StringDecoder("utf8");
  const update = (news) => {
    for (const [name, value] of Object.entries(news ?? {}))
      if (value !== null) usage[name] = value;
  };
  const readEvent = (line) => {
    if (!line.startsWith("data:")) return;
    if (!/"usage"|"message_stop"/.test(line)) return; // most lines are pieces of text
    const event = JSON.parse(line.slice(5));
    if (event.type === "message_start") {
      usage = {};
      update(event.message.usage);
    }
    if (event.type === "message_delta") update(event.usage);
    if (event.type === "message_stop") complete = true;
  };
  return {
    /** Roughly the most it can cost, so that requests at the same time cannot spend the same money. */
    most: costOf(model, {
      cache_creation_input_tokens: usage.input_tokens,
      output_tokens: maxOutput,
    }),
    /** Anthropic accepted the request. It does not charge for requests that it refuses. */
    accept: () => (answered = true),
    read(chunk, isStream) {
      rest += decoder.write(chunk);
      if (!isStream) return;
      const lines = rest.split("\n");
      rest = lines.pop();
      lines.forEach(readEvent);
    },
    end(isStream) {
      if (isStream) return;
      usage = {};
      update(JSON.parse(rest).usage);
      complete = true;
    },
    /** `isCut` means that the agent left before it had the whole answer. */
    cost(isCut) {
      if (!answered && !isCut) return 0;
      if (complete) return costOf(model, usage);
      // Anthropic only reports the output at the end. Until then, this counts 100 tokens a second.
      const seconds = (performance.now() - started) / 1000;
      const guess = Math.min(maxOutput, Math.ceil(seconds * 100));
      const output_tokens = Math.max(usage.output_tokens ?? 0, guess);
      return costOf(model, { ...usage, output_tokens });
    },
  };
}

/**
 * Anthropic can open web pages, run code and call other servers for a request. That would be a way
 * around the approved hosts. Some options also change the price. So only what is known to be harmless
 * is allowed. Returns the reason to refuse a request, or null.
 */
export function problemOf(body) {
  if (!hasPrice(body?.model))
    return `the price of the model ${body?.model} is not known`;
  for (const [name, value] of Object.entries(body)) {
    const isDefault =
      value === null ||
      (name === "speed" && value === "standard") ||
      (name === "inference_geo" && value === "global") ||
      (name === "mcp_servers" && value.length === 0);
    if (!FIELDS.has(name) && !isDefault)
      return `the option ${name} is not allowed`;
  }
  return (
    problemIn(body.tools?.map((definition) => ({ definition }))) ??
    problemIn(body.system) ??
    problemIn(body.messages)
  );
}

/** Looks through messages, and through everything inside them. */
function problemIn(content) {
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    // A conversation can also add a tool along the way.
    const tool = block?.definition ?? block?.tool?.definition;
    if (tool && !LOCAL_TOOL.test(tool.type ?? "custom"))
      return `the tool ${tool.type} is not allowed`;
    if (["url", "file"].includes(block?.source?.type))
      return "files from outside the sandbox are not allowed";
    const problem =
      problemIn(block?.content) ?? problemIn(block?.source?.content);
    if (problem) return problem;
  }
  return null;
}
