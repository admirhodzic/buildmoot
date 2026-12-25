// Costs up to about a dollar each time, and needs ANTHROPIC_API_KEY. Run it with `npm run test:claude`.
// RECORD=1 replaces the recording that the free tests replay.
import { writeFileSync } from "node:fs";
import { startClaude } from "./claude.ts";
import { testAgent } from "./real-agent.ts";

await testAgent({
  ...{ name: "Claude", kind: "claude", provider: "anthropic" },
  ...{ url: "https://api.anthropic.com", key: process.env.ANTHROPIC_API_KEY },
  ...{ model: "claude-sonnet-5-6", start: startClaude },
  ownFiles: { rules: "CLAUDE.md" },
  async costOf(_, updates) {
    const claims = updates.flatMap((x) => JSON.parse(x).cost?.amount ?? []);
    const cost = claims.at(-1) * 1e6;
    return { cost, tolerance: cost / 10 };
  },
  onUpdates(updates) {
    if (process.env.RECORD)
      writeFileSync(
        new URL("../recordings/claude.jsonl", import.meta.url),
        `${updates.join("\n")}\n`,
      );
  },
});
