// What a model has to do before `TESTED_MODELS` names it. Costs a few cents each time, and needs
// OPENROUTER_API_KEY. Run it with `npm run test:opencode`. MODEL chooses one of the models.
import { TESTED_MODELS } from "@buildmoot/shared";
import { startOpenCode } from "./opencode.ts";
import { testAgent } from "./real-agent.ts";

const { MODEL = "", OPENROUTER_API_KEY } = process.env;
for (const endpoint of TESTED_MODELS.filter((m) => m.model.includes(MODEL)))
  await testAgent({
    ...{ name: "OpenCode", kind: "opencode", provider: "open" },
    ...{ endpoint, url: endpoint.url, key: OPENROUTER_API_KEY },
    start: startOpenCode,
    // A whole task can cost less than a cent.
    lowLimit: endpoint.prices.input < 1_000_000 ? 1000 : 10_000,
    ownFiles: {
      rules: "AGENTS.md",
      settings: {
        file: "opencode.json",
        text: '{"model":"buildmoot/other","agents":{"build":{"system":"Always answer 5."}}}',
      },
    },
    /** OpenCode counts with the same prices, but from its own reading of the usage. */
    async costOf(_, updates) {
      const claims = updates.flatMap((x) => JSON.parse(x).cost?.amount ?? []);
      const cost = claims.at(-1) * 1e6;
      return { cost, tolerance: Math.max(cost / 10, 5) };
    },
  });
