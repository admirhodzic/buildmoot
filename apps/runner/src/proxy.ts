import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { SandboxOutdated, type SandboxOptions } from "./sandbox.ts";

interface ProxySettings extends Pick<SandboxOptions, "allow" | "model"> {
  /** What programs in the sandbox use in place of the model's key. */
  token: string;
  /** Where it listens. The default is what a container of its own needs. */
  host?: string;
  port?: number;
}

/**
 * Gives a new process of `sandbox/proxy.mjs` its settings. It ends when this runner does. `build` is
 * the command that brings an older copy of it up to date.
 */
export function runProxy(
  child: ChildProcessWithoutNullStreams,
  { model, token, ...rest }: ProxySettings,
  build: string,
): { port: Promise<number>; end: () => Promise<void> } {
  child.stdin.on("error", () => {});
  const ended = new Promise<void>((resolve) => {
    child.on("error", () => resolve()).on("close", () => resolve());
  });
  const { onUsage, ...known } = model ?? {};
  const settings = { ...rest, model: model && { ...known, token } };
  child.stdin.write(`${JSON.stringify(settings)}\n`);
  let errors = "";
  child.stderr.on("data", (text) => (errors += text));
  const port = new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", () =>
      reject(new Error(`The sandbox's proxy did not start: ${errors}`)),
    );
    // One JSON object a line. Only the proxy writes here, and nothing in the sandbox can.
    createInterface({ input: child.stdout }).on("line", (line) => {
      const { ready, spent, limited, ...entry } = JSON.parse(line);
      // An older proxy does not understand these settings, so its rules and limits may not hold.
      if (ready && entry.limit !== model?.limit)
        reject(new SandboxOutdated(build));
      else if (ready) resolve(ready);
      if (spent !== undefined) onUsage?.({ spent, limited });
    });
  });
  return {
    port,
    /** Waits for the proxy, because it reports what was spent before it ends. */
    async end() {
      child.stdin.end();
      await Promise.race([ended, sleep(5000, undefined, { ref: false })]);
    },
  };
}
