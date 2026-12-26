import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import type { Readable } from "node:stream";
import {
  SandboxOutdated,
  type Sandbox,
  type SandboxOptions,
  type SandboxProcess,
} from "./sandbox.ts";

const IMAGE = process.env.SANDBOX_IMAGE || "buildmoot-sandbox";
const LABEL = "buildmoot.expires";
/** Gives a script exactly as many bytes as its input has. */
const READ = `size=$1 script=$2; shift 2; head -c "$size" | sh -c "$script" sh "$@"`;

interface RunOptions {
  input?: Readable;
  onOutput?: (text: string) => void;
  signal?: AbortSignal;
}

function run(args: string[], { input, onOutput, signal }: RunOptions = {}) {
  return new Promise<{ code: number; output: string }>((resolve, reject) => {
    const child = spawn("docker", args, {
      stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
      signal,
    });
    let output = "";
    for (const stream of [child.stdout!, child.stderr!]) {
      stream.setEncoding("utf8").on("data", (text: string) => {
        if (onOutput) onOutput(text);
        else output += text;
      });
    }
    if (input) {
      child.stdin!.on("error", () => {}); // the exit code tells what went wrong
      input.on("error", reject).pipe(child.stdin!);
    }
    child
      .on("error", reject)
      .on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}
async function docker(...args: string[]): Promise<string> {
  const { code, output } = await run(args);
  if (code !== 0) throw new Error(`docker ${args[0]} failed: ${output.trim()}`);
  return output.trim();
}

/** Lets the runner talk to a program it started. */
export function processOf(
  child: ChildProcessWithoutNullStreams,
): SandboxProcess {
  let errors = "";
  child.stdin.on("error", () => {}); // `closed` tells that it ended
  child.stderr.on("data", (text) => {
    errors = (errors + text).slice(-2000);
  });
  const closed = new Promise<string>((resolve) => {
    child.on("error", (error) => resolve(String(error)));
    child.on("close", () => resolve(errors));
  });
  return { input: child.stdin, output: child.stdout, closed };
}

/**
 * Two containers: one for the agent on a network without a way out, and a proxy that reaches both
 * that network and the internet.
 */
export async function createDockerSandbox({
  allow,
  model,
  signal,
  lifetimeMs = 60 * 60 * 1000,
}: SandboxOptions): Promise<Sandbox> {
  const name = `buildmoot-${randomUUID()}`;
  const proxy = `${name}-proxy`;
  const label = ["--label", `${LABEL}=${Date.now() + lifetimeMs}`];
  const limits = ["--cap-drop", "ALL", "--security-opt", "no-new-privileges"];
  let endProxy = async () => {};
  const remove = async () => {
    await endProxy(); // it reports what was spent before it ends
    await run(["rm", "--force", "--volumes", name, proxy]);
    await run(["network", "rm", name]);
  };
  const token = `run-${randomUUID()}`;
  const startProxy = async () => {
    // Attached, so that the proxy ends when this runner does. See sandbox/proxy.mjs.
    const child = spawn("docker", [
      ...["run", "--interactive", "--name", proxy, ...label, ...limits],
      ...["--memory", "256m", IMAGE, "node", "/proxy.mjs"],
    ]);
    child.stdin.on("error", () => {});
    const ended = new Promise<void>((resolve) => {
      child.on("error", () => resolve()).on("close", () => resolve());
    });
    endProxy = async () => {
      child.stdin.end();
      await Promise.race([ended, sleep(5000, undefined, { ref: false })]);
    };
    const { onUsage, ...rest } = model ?? {};
    const settings = { allow, model: model && { ...rest, token } };
    child.stdin.write(`${JSON.stringify(settings)}\n`);
    let errors = "";
    child.stderr.on("data", (text) => (errors += text));
    await new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", () =>
        reject(new Error(`The sandbox's proxy did not start: ${errors}`)),
      );
      // One JSON object a line. Only the proxy writes here, and nothing in the sandbox can.
      createInterface({ input: child.stdout }).on("line", (line) => {
        const { ready, spent, limited, ...entry } = JSON.parse(line);
        // An older proxy does not understand these settings, so its rules and limits may not hold.
        if (ready && entry.limit !== model?.limit)
          reject(new SandboxOutdated());
        else if (ready) resolve();
        if (spent !== undefined) onUsage?.({ spent, limited });
      });
    });
    await docker("network", "connect", "--alias", "proxy", name, proxy);
  };
  const startAgent = () =>
    docker(
      ...[
        "run",
        "--detach",
        "--init",
        "--name",
        name,
        "--network",
        name,
        ...label,
        ...limits,
      ],
      ...["--memory", "2g", "--cpus", "2", "--pids-limit", "512"],
      // Without this, some versions of Docker answer address lookups from closed networks.
      ...["--dns", "127.0.0.1"],
      ...[
        "--env",
        "HTTPS_PROXY=http://proxy:8080",
        "--env",
        "HTTP_PROXY=http://proxy:8080",
        "--env",
        "NO_PROXY=proxy",
      ],
      ...["--env", "CI=true", IMAGE],
    );
  try {
    await docker("network", "create", "--internal", ...label, name);
    // Waits for both, so that nothing is still starting when a failure is cleaned up.
    for (const result of await Promise.allSettled([
      startProxy(),
      startAgent(),
    ])) {
      if (result.status === "rejected") throw result.reason;
    }
    signal.throwIfAborted();
  } catch (error) {
    await remove();
    throw error;
  }
  return {
    name,
    model: { url: "http://proxy:8080", token },
    remove,
    start(command, { cwd, env }) {
      const child = spawn(
        "docker",
        [
          ...["exec", "--interactive", "--workdir", cwd],
          ...Object.entries(env).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
          ...[name, ...command],
        ],
        { signal },
      );
      return processOf(child);
    },
    async exec(
      script,
      { args = [], cwd = "/work", input, onOutput = () => {} } = {},
    ) {
      const command = [
        "exec",
        ...(input ? ["--interactive"] : []),
        "--workdir",
        cwd,
        name,
      ];
      // Docker can lose the end of an input that ends at once. `head` does not wait for that.
      const shell = input
        ? ["sh", "-c", READ, "sh", String(input.size), script, ...args]
        : ["sh", "-c", script, "sh", ...args];
      const options = { input: input?.stream, onOutput, signal };
      return (await run([...command, ...shell], options)).code;
    },
  };
}

/** Removes sandboxes that outlived their time because a runner crashed. */
export async function removeExpiredSandboxes(): Promise<void> {
  const format = `{{.ID}} {{.Label "${LABEL}"}}`;
  for (const [list, remove] of [
    [
      ["ps", "--all"],
      ["rm", "--force", "--volumes"],
    ],
    [
      ["network", "ls"],
      ["network", "rm"],
    ],
  ] as const) {
    const lines = await docker(
      ...list,
      "--filter",
      `label=${LABEL}`,
      "--format",
      format,
    );
    const ids = lines.split("\n").flatMap((line) => {
      const [id, expires] = line.trim().split(" ");
      return id && Number(expires) < Date.now() ? [id] : [];
    });
    if (ids.length) await run([...remove, ...ids]);
  }
}

/** Says why this Docker version is unsafe for closed networks, or returns null. See GHSA-mq39-4gv4-mvpx. */
export function dockerProblem(version: string): string | null {
  const [major = 0, minor = 0, patch = 0] = version.split(/[.-]/).map(Number);
  const fixed =
    major >= 26 ||
    (major === 25 && patch >= 5) ||
    (major === 23 && (minor > 0 || patch >= 11));
  if (fixed) return null;
  return `Docker ${version} can leak data from closed networks through address lookups. Update it before running code you do not trust.`;
}
export const dockerVersion = () =>
  docker("version", "--format", "{{.Server.Version}}");
