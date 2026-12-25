import { createAcpAdapter } from "./acp.ts";
import type { AgentAdapter } from "./agent.ts";
import type { Sandbox } from "./sandbox.ts";

/** Starts Claude in a sandbox. The image installs it; it is not a dependency of this repository. */
export function startClaude(
  sandbox: Sandbox,
  { cwd, model, rules }: { cwd: string; model: string; rules: string },
): AgentAdapter {
  const agent = sandbox.start(["claude-agent-acp"], {
    cwd,
    env: {
      ANTHROPIC_API_KEY: sandbox.model.token,
      ANTHROPIC_BASE_URL: sandbox.model.url,
      ANTHROPIC_MODEL: model,
      // Usage reports and the like. The proxy would refuse them anyway.
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
  });
  return createAcpAdapter(agent, {
    mode: "bypassPermissions",
    meta: {
      systemPrompt: { append: rules }, // after Claude Code's own
      claudeCode: {
        options: {
          settingSources: ["project"], // the repository's own instructions for Claude
          disallowedTools: ["WebSearch", "WebFetch"], // these would run outside the sandbox
          maxTurns: 100,
          title: "Buildmoot run", // otherwise Claude Code pays for a request to think of one
        },
      },
    },
  });
}
