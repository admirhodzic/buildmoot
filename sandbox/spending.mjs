// What model requests cost, and whether a run may make another one.
import { StringDecoder } from "node:string_decoder";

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
export const hasPrice = (model) => Object.hasOwn(PRICES, nameOf(model));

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
export function costOf(model, usage) {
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
 * Keeps a run within its limit. A request may start while money is left, so the last one can go over.
 * When several are under way, a new one waits unless all of them together fit.
 */
export function createBudget(limit, report) {
  let spent = 0;
  let reserved = 0;
  const active = new Set();
  let wake = [];
  const tell = (limited) => report({ spent: Math.ceil(spent), limited });
  return {
    /** Returns a function to call once with the real cost, or null when the limit is reached. */
    async reserve(most) {
      while (active.size && spent + reserved + most > limit)
        await new Promise((resolve) => wake.push(resolve));
      if (spent >= limit) {
        tell(true);
        return null;
      }
      const settle = (cost) => {
        if (!active.delete(settle)) return;
        reserved -= most;
        spent += cost;
        if (cost) tell(false);
        wake.forEach((resolve) => resolve());
        wake = [];
      };
      reserved += most;
      active.add(settle);
      return settle;
    },
  };
}
