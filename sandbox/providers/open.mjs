// What the proxy needs to know about open-weight models, as far as OpenCode uses them. They have
// addresses that owners enter, and APIs that work like OpenAI's Chat Completions.
import { StringDecoder } from "node:string_decoder";

const CHAT = "/chat/completions";
const FIELDS = new Set(
  `frequency_penalty max_completion_tokens max_tokens messages model parallel_tool_calls presence_penalty
  prompt_cache_key reasoning reasoning_effort seed stop stream stream_options temperature tool_choice tools top_k top_p`.split(
    /\s+/,
  ),
);
const ROLES = new Set(["system", "developer", "user", "assistant", "tool"]);
const MAX_OUTPUT = 32_000;

/** Prices are millionths of a dollar for a million tokens. */
export function create({ url, open: { name, model, host, prices } }) {
  const isOpenRouter = new URL(url).host === "openrouter.ai";
  const priceOf = (input, cached, output) =>
    (input * prices.input + cached * prices.cached + output * prices.output) /
    1e6;

  return {
    name,
    paths: { [CHAT]: true },
    tokenOf: (headers) => headers.authorization?.replace(/^Bearer /i, ""),
    authorize: (key) => ({ authorization: `Bearer ${key}` }),
    HEADERS: /^(accept|user-agent)$/,
    LIMIT_STATUS: 400, // OpenCode does not repeat a request after it
    errorOf: (message) => ({
      error: { message, type: "invalid_request_error", code: 400 },
    }),

    prepare: (body) => ({
      ...body,
      ...(body.stream && { stream_options: { include_usage: true } }),
      // One company, so that the price is known, and none that keeps what people send.
      ...(isOpenRouter && {
        usage: { include: true },
        provider: {
          data_collection: "deny",
          ...(host && { only: [host], allow_fallbacks: false }),
        },
      }),
    }),

    meter({ max_tokens, max_completion_tokens }, bytes) {
      const started = performance.now();
      const maxOutput =
        Number(max_completion_tokens ?? max_tokens) || MAX_OUTPUT;
      const guess = (tokens) => priceOf(Math.ceil(bytes / 3), 0, tokens);
      let answered = false;
      let cost = null;
      let rest = "";
      const decoder = new StringDecoder("utf8");
      const settle = (answer) => {
        const usage = answer?.usage;
        if (!usage) return;
        if (isOpenRouter && typeof usage.cost === "number")
          return void (cost = Math.max(0, usage.cost * 1e6));
        const count = (value) => Math.max(0, Number(value) || 0);
        const input = count(usage.prompt_tokens);
        const cached = Math.min(
          input,
          count(
            usage.prompt_tokens_details?.cached_tokens ??
              usage.prompt_cache_hit_tokens,
          ),
        );
        const output = count(usage.completion_tokens);
        if (input + output) cost = priceOf(input - cached, cached, output);
      };
      const readEvent = (line) => {
        if (line.startsWith("data:") && line.includes('"usage"'))
          settle(JSON.parse(line.slice(5)));
      };
      return {
        most: guess(maxOutput),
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
        /** Without a count from the model's side, it guesses from the size and the time. */
        cost(isCut) {
          if (cost !== null) return cost;
          if (!answered && !isCut) return 0;
          const seconds = (performance.now() - started) / 1000;
          return guess(Math.min(maxOutput, Math.ceil(seconds * 100)));
        },
      };
    },

    /** Why this request is refused, or null. */
    problemOf(body) {
      if (body?.model !== model)
        return `the model ${body?.model} is not the one of this run`;
      for (const [name, value] of Object.entries(body))
        if (!FIELDS.has(name) && value !== null)
          return `the option ${name} is not allowed`;
      for (const tool of body.tools ?? [])
        if (tool.type !== "function")
          return `the tool ${tool.type} is not allowed`;
      for (const message of body.messages) {
        if (!ROLES.has(message.role))
          return `${message.role} is not allowed in the conversation`;
        if (!Array.isArray(message.content)) continue;
        for (const part of message.content) {
          // Otherwise the model's side would fetch any address for the agent.
          const isImage =
            part.type === "image_url" &&
            String(part.image_url?.url).startsWith("data:");
          if (part.type !== "text" && !isImage)
            return `${part.type} is not allowed in the conversation`;
        }
      }
      return null;
    },
  };
}
