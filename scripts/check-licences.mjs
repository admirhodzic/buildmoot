// Keeps software under Anthropic's commercial terms out of this AGPL repository.
// Sandboxes install it separately.
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const BLOCKED = [
  "@anthropic-ai/claude-agent-sdk",
  "@anthropic-ai/claude-code",
  // Apache-2.0 itself, but it installs the Claude Agent SDK.
  "@agentclientprotocol/claude-agent-acp",
];

/** Returns the blocked packages found in a parsed package-lock.json, sorted. */
export function findBlocked(lockfile) {
  const found = new Set();
  for (const [path, entry] of Object.entries(lockfile.packages ?? {})) {
    // An aliased install keeps the real package name in `name`.
    const name = entry.name ?? path.split("node_modules/").at(-1);
    // Platform builds add a suffix, such as claude-agent-sdk-linux-x64.
    if (BLOCKED.some((b) => name === b || name.startsWith(`${b}-`))) {
      found.add(name);
    }
  }
  return [...found].sort();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const lockfile = JSON.parse(await readFile("package-lock.json", "utf8"));
  const blocked = findBlocked(lockfile);
  if (blocked.length > 0) {
    console.error(
      `These packages must be installed separately, not as dependencies: ${blocked.join(", ")}`,
    );
    process.exitCode = 1;
  } else {
    console.log("No blocked packages found.");
  }
}
