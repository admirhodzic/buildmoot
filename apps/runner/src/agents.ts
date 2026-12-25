import type { AgentAdapter } from "./agent.ts";
import { startClaude } from "./claude.ts";
import { startCodex } from "./codex.ts";
import type { Sandbox } from "./sandbox.ts";

/** A program that can do the work of an agent. */
export interface AgentKind {
  /** For agents that do not choose one themselves. */
  model: string;
  start(
    sandbox: Sandbox,
    options: { cwd: string; model: string; rules: string },
  ): AgentAdapter;
}

/**
 * Every kind of agent that this runner knows, by the name that the database uses. To add one, write
 * its adapter and add it here. Its program goes into the sandbox's image.
 */
export const agentKinds = (
  env: Record<string, string | undefined>,
): Record<string, AgentKind> => ({
  claude: {
    model: env.CLAUDE_MODEL || "claude-sonnet-5-6",
    start: startClaude,
  },
  codex: {
    model: env.CODEX_MODEL || "gpt-6.2-sol",
    start: startCodex,
  },
});
