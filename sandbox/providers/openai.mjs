// What the proxy needs to know about OpenAI's API, as far as Codex uses it. It exports the same things
// as every file in this folder.
import { StringDecoder } from "node:string_decoder";

const RESPONSES = "/v1/responses";
const FIELDS = new Set(
  `client_metadata include input instructions max_output_tokens model parallel_tool_calls
  prompt_cache_key reasoning service_tier store stream text tool_choice tools`.split(
    /\s+/,
  ),
);
/** Parts of a conversation in which the sandbox does the work. In others, such as web searches, OpenAI does. */
const ITEMS = new Set(
  `additional_tools compaction compaction_trigger custom_tool_call custom_tool_call_output
  function_call function_call_output message reasoning tool_search_call tool_search_output`.split(
    /\s+/,
  ),
);
const TEXTS = new Set(
  "encrypted_content input_text output_text reasoning_text refusal summary_text text".split(
    " ",
  ),
);

export const name = "OpenAI";
/** The parts of the API that the agent may use, and whether each costs money. */
export const paths = { [RESPONSES]: true };

/** What the agent sent as its key, which is the run's token. */
export const tokenOf = (headers) =>
  headers.authorization?.replace(/^Bearer /i, "");
export const authorize = (key) => ({ authorization: `Bearer ${key}` });
/** Which of the agent's headers go along. */
export const HEADERS =
  /^(accept|user-agent|originator|session-id|thread-id|x-client-request-id|x-codex-(beta-features|exclude|exclude-stream-fields|turn-metadata|turn-state|window-id)|x-openai-internal-codex-responses-lite)$/;

/** Codex does not repeat a request that was refused with this status. */
export const LIMIT_STATUS = 400;
export const errorOf = (message) => ({
  error: { message, type: "invalid_request_error", param: null, code: null },
});

/** Otherwise the settings of the key's project decide, and those can choose a faster and dearer service. */
export const prepare = (body) => ({ ...body, service_tier: "default" });

// Dollars per million tokens, which is the same as millionths of a dollar per token:
// input, input read from the cache, output. Writing to the cache costs 1.25 times the input price for
// 30 minutes, and 2.5 times the input price for 12 hours.
// From https://developers.openai.com/api/docs/pricing on 2026-12-25. A model that is not listed cannot
// be used, because its cost could not be counted.
const PRICES = {
  "gpt-6.3-astra": [8, 0.4, 40],
  "gpt-6.2-astra": [8, 0.4, 40],
  "gpt-6-astra": [10, 1, 50],
  "gpt-6.2-sol": [2, 0.1, 10],
  "gpt-6.1-sol": [2, 0.1, 10],
  "gpt-6-sol": [2, 0.2, 10],
  "gpt-6.1-terra": [1, 0.05, 5],
  "gpt-6-luna": [0.1, 0.01, 0.5],
  "gpt-5.6-sol": [5, 0.5, 30],
  "gpt-5.6-terra": [2, 0.2, 12],
  "gpt-5.6-luna": [0.2, 0.02, 1.2],
  "gpt-5.5": [5, 0.5, 30],
  "gpt-5.4": [2.5, 0.25, 15],
};
/** With more input than this, all input of the request costs twice as much, and its output 1.5 times. */
const LONG = 272_000;
/** What a model can write at most when the request does not say. Codex does not. */
const MAX_OUTPUT = 128_000;

const nameOf = (model) => String(model).replace(/-\d{4}-\d\d-\d\d$/, ""); // some names end with a date
const hasPrice = (model) => Object.hasOwn(PRICES, nameOf(model));

/** The cost of one request in millionths of a dollar, from the usage that OpenAI reported. */
function costOf(model, usage) {
  const input = usage.input_tokens ?? 0; // with everything read from and written to the cache
  const details = usage.input_tokens_details ?? {};
  const read = details.cached_tokens ?? 0;
  const written = details.cache_write_tokens ?? 0;
  const forHours = details.cache_write_tokens_details?.ttl_12h_tokens ?? 0;
  const plain = Math.max(0, input - read - written);
  const [inputPrice, readPrice, outputPrice] = PRICES[nameOf(model)];
  const isLong = input > LONG;
  return (
    ((plain + (written - forHours) * 1.25 + forHours * 2.5) * inputPrice +
      read * readPrice) *
      (isLong ? 2 : 1) +
    (usage.output_tokens ?? 0) * outputPrice * (isLong ? 1.5 : 1)
  );
}

/** Follows one request from before it is sent, when its cost can only be guessed. */
export function meter({ model, max_output_tokens }, bytes) {
  const started = performance.now();
  const maxOutput = Number(max_output_tokens) || MAX_OUTPUT;
  const input = Math.ceil(bytes / 3);
  const guess = (output_tokens) =>
    costOf(model, {
      input_tokens: input,
      input_tokens_details: { cache_write_tokens: input },
      output_tokens,
    });
  let answered = false;
  let cost = null;
  let rest = "";
  const decoder = new StringDecoder("utf8");
  const settle = (response) => {
    if (!response?.usage) return;
    // OpenAI can answer with another model than the one that was asked for.
    const used = hasPrice(response.model) ? response.model : model;
    cost = costOf(used, response.usage);
  };
  const readEvent = (line) => {
    if (!line.startsWith("data:")) return;
    // Most lines are pieces of text. Only the last one has the usage.
    if (!/"response\.(completed|incomplete|failed)"/.test(line)) return;
    const event = JSON.parse(line.slice(5));
    if (/^response\.(completed|incomplete|failed)$/.test(event.type))
      settle(event.response);
  };
  return {
    /** Roughly the most it can cost, so that requests at the same time cannot spend the same money. */
    most: guess(maxOutput),
    /** OpenAI accepted the request. It does not charge for requests that it refuses. */
    accept: () => (answered = true),
    read(chunk, isStream) {
      rest += decoder.write(chunk);
      if (!isStream) return;
      const lines = rest.split("\n");
      rest = lines.pop();
      lines.forEach(readEvent);
    },
    end(isStream) {
      if (isStream) readEvent(rest);
      else settle(JSON.parse(rest));
    },
    /** `isCut` means that the agent left before it had the whole answer. */
    cost(isCut) {
      if (cost !== null) return cost;
      if (!answered && !isCut) return 0;
      // OpenAI only reports the usage at the end. Until then, this counts 100 tokens a second.
      const seconds = (performance.now() - started) / 1000;
      return guess(Math.min(maxOutput, Math.ceil(seconds * 100)));
    },
  };
}

/**
 * OpenAI can search the web, run code and call other servers for a request. That would be a way around
 * the approved hosts. Some options also change the price. So only what is known to be harmless is
 * allowed. Returns the reason to refuse a request, or null.
 */
export function problemOf(body) {
  if (!hasPrice(body?.model))
    return `the price of the model ${body?.model} is not known`;
  for (const [name, value] of Object.entries(body))
    if (!FIELDS.has(name) && value !== null)
      return `the option ${name} is not allowed`;
  if (![undefined, null, "auto", "default"].includes(body.service_tier))
    return `the service tier ${body.service_tier} is not allowed`;
  // By default, OpenAI keeps conversations for others in the organization to see.
  if (body.store !== false) return "storing the conversation is not allowed";
  return problemInTools(body.tools) ?? problemInItems(body.input);
}

/** Codex lists its tools inside the conversation, not in the request's `tools`. */
function problemInItems(items) {
  if (typeof items === "string") return null;
  for (const item of items) {
    const type = item.type ?? (item.role ? "message" : "item_reference");
    if (!ITEMS.has(type)) return `${type} is not allowed in the conversation`;
    const problem =
      problemInTools(item.tools) ??
      problemInContent(item.content) ??
      problemInContent(item.output);
    if (problem) return problem;
  }
  return null;
}

function problemInTools(tools) {
  for (const tool of tools ?? []) {
    const isLocal =
      ["function", "custom", "namespace"].includes(tool.type) ||
      (tool.type === "tool_search" && tool.execution === "client");
    if (!isLocal) return `the tool ${tool.type} is not allowed`;
    const problem = problemInTools(tool.tools);
    if (problem) return problem;
  }
  return null;
}

function problemInContent(content) {
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    const isImage =
      part.type === "input_image" &&
      !part.file_id &&
      String(part.image_url).startsWith("data:");
    if (part.type === "input_image" && !isImage)
      return "files from outside the sandbox are not allowed";
    if (!isImage && !TEXTS.has(part.type))
      return `${part.type} is not allowed in the conversation`;
  }
  return null;
}
