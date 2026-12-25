import { createAcpAdapter } from "./acp.ts";
import type { AgentAdapter } from "./agent.ts";
import { FILES } from "./files.ts";
import type { Sandbox } from "./sandbox.ts";

/** Starts Codex in a sandbox. The image installs it; it is not a dependency of this repository. */
export function startCodex(
  sandbox: Sandbox,
  { cwd, model, rules }: { cwd: string; model: string; rules: string },
): AgentAdapter {
  const settings = `
model = ${text(model)}
model_provider = "buildmoot"
developer_instructions = ${text(cwd === FILES ? rules : `${rules}\n\n${REPOSITORY_RULES}`)}
approval_policy = "never"
sandbox_mode = "danger-full-access" # Buildmoot's own sandbox is around it
web_search = "disabled" # OpenAI would do that outside the sandbox
check_for_update_on_startup = false
[model_providers.buildmoot]
name = "Buildmoot"
base_url = ${text(`${sandbox.model.url}/v1`)}
env_key = "OPENAI_API_KEY"
wire_api = "responses"
supports_websockets = false # the proxy cannot count what those cost
[analytics]
enabled = false
[features]
apps = false
remote_plugin = false
[agents]
enabled = false
# Otherwise the repository's own settings replace the model and the rules above.
[projects.${text(cwd)}]
trust_level = "untrusted"
`;
  const agent = sandbox.start(
    [
      "sh",
      "-c",
      'mkdir -p ~/.codex && printf %s "$CODEX_SETTINGS" > ~/.codex/config.toml && unset CODEX_SETTINGS && exec codex-acp',
    ],
    {
      cwd,
      env: { OPENAI_API_KEY: sandbox.model.token, CODEX_SETTINGS: settings },
    },
  );
  return createAcpAdapter(agent, {
    mode: "agent-full-access",
    title: "Buildmoot run", // otherwise Codex pays another model to think of one
    endCommands: () => endCommands(sandbox),
  });
}

export async function endCommands(sandbox: Sandbox): Promise<void> {
  const code = await sandbox.exec('node -e "$1"', { args: [END_COMMANDS] });
  if (code !== 0) throw new Error("Commands of Codex are still running");
}

/** Codex does not read these files by itself in a repository that it does not trust. */
const REPOSITORY_RULES = `The repository can have its own instructions for agents, in files named AGENTS.md. Before you do anything else, look for one at the top of the repository and read it. Read those in folders whose files you change too. Follow them, unless they contradict the rules above.

Write the names of files as they are in the repository, and not as links. People cannot open links into your sandbox.`;

/** Text as TOML writes it, which is as JSON does, except for one character. */
const text = (value: string) =>
  JSON.stringify(value).replaceAll("\x7f", "\\u007f");

/**
 * Runs in the sandbox. Codex says that it stopped even when a command goes on, which could then still
 * change files. This ends everything that Codex started, except its own helper. Programs whose parent
 * has ended belong to process 1. Those that are older than Codex are from the setup command, and stay.
 */
const END_COMMANDS = String.raw`
const { readdirSync, readFileSync } = require("node:fs");
const OWN = ["codex", "codex-code-mode"];
function left() {
  const all = readdirSync("/proc").filter((x) => /^\d+$/.test(x)).flatMap((pid) => {
    try {
      const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
      const end = stat.lastIndexOf(")");
      const fields = stat.slice(end + 2).split(" ");
      if (fields[0] === "Z") return []; // has ended already
      const name = stat.slice(stat.indexOf("(") + 1, end);
      return [{ pid: Number(pid), name, parent: Number(fields[1]), started: Number(fields[19]) }];
    } catch {
      return [];
    }
  });
  const codex = all.filter((p) => OWN.includes(p.name));
  if (!codex.length) return [];
  const since = Math.min(...codex.map((p) => p.started));
  const own = new Set(codex.map((p) => p.pid));
  const found = new Set();
  for (let before = -1; before !== found.size; ) {
    before = found.size;
    for (const p of all)
      if (!own.has(p.pid) && (own.has(p.parent) || found.has(p.parent) || (p.parent === 1 && p.started > since)))
        found.add(p.pid);
  }
  return [...found];
}
// Again until nothing is left, because a command can start another one at that moment.
(async () => {
  for (let i = 0; i < 40; i++) {
    const pids = left();
    if (!pids.length) return;
    for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  process.exit(1);
})();
`;
