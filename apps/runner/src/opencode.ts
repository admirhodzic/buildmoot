import type { ModelSettings } from "@buildmoot/shared";
import { createAcpAdapter } from "./acp.ts";
import type { AgentAdapter } from "./agent.ts";
import type { AgentOptions } from "./agents.ts";
import type { Sandbox } from "./sandbox.ts";

/** Dollars, for OpenCode's own count. What a run may spend is up to the proxy. */
const costOf = ({ input, cached, output }: ModelSettings["prices"]) => ({
  ...{ input: input / 1e6, output: output / 1e6 },
  cache: { read: cached / 1e6, write: 0 },
});

/** Starts OpenCode in a sandbox, with an open-weight model. */
export function startOpenCode(
  sandbox: Sandbox,
  { cwd, model, rules, endpoint }: AgentOptions,
): AgentAdapter {
  if (!endpoint) throw new Error("OpenCode needs to know where its model is");
  const { context, prices } = endpoint;
  const deny = (action: string) => ({ action, resource: "*", effect: "deny" });
  const settings = {
    model: `buildmoot/${model}`,
    default_agent: "build",
    instructions: [`${cwd}/AGENTS.md`], // the only thing that counts from the repository itself
    ...{ update: "disable", share: "disabled" },
    ...{ snapshots: false, warming: false },
    plugins: ["/opt/buildmoot-opencode"],
    providers: {
      buildmoot: {
        package: "@opencode/ai/providers/openai-compatible",
        env: ["BUILDMOOT_TOKEN"],
        settings: { baseURL: sandbox.model.url },
        models: {
          [model]: {
            modelID: model,
            limit: {
              context,
              output: Math.min(32_000, Math.floor(context / 4)),
            },
            cost: costOf(prices),
          },
        },
      },
    },
    policies: [
      deny("provider.use"),
      { action: "provider.use", resource: "buildmoot", effect: "allow" },
      deny("websearch.use"),
    ],
    permissions: [
      { action: "*", resource: "*", effect: "allow" }, // Buildmoot's own sandbox is around it
      ...["webfetch", "websearch", "subagent", "question"].map(deny),
      // Its own sessions, worktrees and schedules, which would work around Buildmoot's.
      ...["execute", "opencode_*", "automation_*"].map(deny),
    ],
    agents: { title: { disabled: true } }, // otherwise it pays for a request to think of one
  };
  const agent = sandbox.start(["sh", "-c", START], {
    cwd,
    env: {
      BUILDMOOT_TOKEN: sandbox.model.token,
      // Otherwise the repository's settings replace the rules, and its plugins run inside OpenCode.
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      SETTINGS: JSON.stringify(settings),
      RULES: rules,
    },
  });
  /** Calls the plugin in `sandbox/opencode`. */
  const call = async (name: string, input: object) => {
    let output = "";
    await sandbox.exec('node -e "$1" "$2"', {
      args: [CALL, JSON.stringify({ call: name, input })],
      onOutput: (text) => (output += text),
    });
    const { result, error } = JSON.parse(output);
    if (error !== undefined) throw new Error(`OpenCode's plugin: ${error}`);
    return result;
  };
  return createAcpAdapter(agent, {
    mode: "build",
    steering: {
      give: (sessionID, text) => call("give", { sessionID, text }),
      hasSeen: (sessionID, ids) => call("hasSeen", { sessionID, ids }),
    },
  });
}

/** These settings outrank all others that OpenCode finds. */
const START = `mkdir -p ~/.config/opencode &&
printf %s "$RULES" > ~/.config/opencode/AGENTS.md &&
printf %s "$SETTINGS" > /etc/opencode/opencode.json &&
unset RULES SETTINGS && exec opencode acp`;

const CALL = `const s = require("node:net").connect("/tmp/buildmoot-opencode.sock", () => s.end(process.argv[1]));
let text = "";
s.on("data", (d) => (text += d));
s.on("end", () => console.log(text));
s.on("error", (e) => console.log(JSON.stringify({ error: String(e) })));`;
