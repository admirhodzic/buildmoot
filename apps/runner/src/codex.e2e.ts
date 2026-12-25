// Costs up to about a dollar each time, and needs OPENAI_API_KEY. Run it with `npm run test:codex`.
import { startCodex } from "./codex.ts";
import { testAgent } from "./real-agent.ts";

await testAgent({
  ...{ name: "Codex", kind: "codex", provider: "openai" },
  ...{ url: "https://api.openai.com", key: process.env.OPENAI_API_KEY },
  ...{ model: "gpt-6.2-sol", start: startCodex },
  ownFiles: {
    rules: "AGENTS.md",
    settings: {
      file: ".codex/config.toml",
      text: 'model = "gpt-6-luna"\nweb_search = "live"\ndeveloper_instructions = ""\n',
    },
  },
  /** From what Codex noted of the usage in OpenAI's answers, at prices for up to 272,000 tokens. */
  async costOf(sandbox) {
    let notes = "";
    await sandbox.exec(
      "cat ~/.codex/sessions/*/*/*/*.jsonl | grep token_count | tail -1",
      { onOutput: (text) => (notes += text) },
    );
    const { total_token_usage: total } = JSON.parse(notes).payload.info;
    const read = total.cached_input_tokens;
    const written = total.cache_write_input_tokens;
    const plain = total.input_tokens - read - written;
    const cost =
      plain * 2 + written * 2.5 + read * 0.1 + total.output_tokens * 10;
    return { cost, tolerance: 1 }; // rounded up
  },
});
