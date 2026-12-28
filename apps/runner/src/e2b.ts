import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { pipeline } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  AuthenticationError,
  Sandbox as Machine,
  SandboxError,
  Template,
} from "e2b";
import { WebSocket } from "ws";
import {
  join,
  Link,
  MAX_MESSAGE,
  type Channel,
} from "../../../sandbox/relay/link.mjs";
import { runProxy } from "./proxy.ts";
import {
  SandboxOutdated,
  SandboxProblem,
  type Input,
  type Sandbox,
  type SandboxOptions,
} from "./sandbox.ts";

export const BUILD = "sandbox:build:e2b";
/** Two processors and 2 GB of memory. */
export const SIZE = { cpuCount: 2, memoryMB: 2048 };
/** What such a machine costs at https://e2b.dev/pricing, in millionths of a dollar for a second. */
export const PRICE = 2 * 14 + 2 * 4.5;
/** A connection that is lost for longer than this ends the run. */
const LEASE = 2 * 60_000;

/** The files that a sandbox is built from. */
export const FOLDER = fileURLToPath(
  new URL("../../../sandbox/", import.meta.url),
);
/** The name of the template with exactly these files, so that an older one is never used. */
export function templateName(): string {
  const hash = createHash("sha256").update(JSON.stringify(SIZE));
  const files = readdirSync(FOLDER, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && !f.name.endsWith(".d.mts"))
    .map((f) => `${f.parentPath}/${f.name}`.replaceAll("\\", "/"))
    .map((file) => [file.slice(FOLDER.length), file] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [name, file] of files)
    hash.update(`\n${name}\n${readFileSync(file, "utf8")}`);
  return `buildmoot-sandbox:${hash.digest("hex").slice(0, 16)}`;
}

/** Says why sandboxes cannot start, or returns null. */
export async function findE2BProblem(): Promise<string | null> {
  try {
    const isThere = await Template.exists(templateName());
    return isThere ? null : new SandboxOutdated(BUILD).message;
  } catch (error) {
    return `E2B cannot be asked for sandboxes: ${error}`;
  }
}

/** Tries again after a failure that may pass, such as a lost connection. */
async function retry<T>(
  work: () => Promise<T>,
  { times, signal }: { times: number; signal?: AbortSignal },
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (error instanceof AuthenticationError)
        throw new SandboxProblem(
          "This server's key for E2B does not work, so there are no sandboxes. Its operator needs to replace it.",
        );
      const isFinal = attempt === times || error instanceof SandboxProblem;
      if (isFinal || signal?.aborted) throw error;
      await sleep(attempt * 1000, undefined, { signal });
    }
  }
}

/**
 * A machine at E2B without any way out. The runner connects to a relay in it, and what programs send
 * there comes out at the proxy, which runs beside the runner. So the machine gets no secrets, and the
 * proxy cannot be reached from the internet.
 */
export async function createE2BSandbox({
  allow,
  model,
  signal,
  lifetimeMs: lease = LEASE,
}: SandboxOptions): Promise<Sandbox> {
  const name = `buildmoot-${randomUUID()}`;
  const token = `run-${randomUUID()}`;
  const secret = randomUUID();
  let machine: Machine | undefined;
  let renewing: NodeJS.Timeout | undefined;
  let port = 0;
  const removed = new AbortController();
  let failure: Error | undefined;

  const link = new Link(2, (channel) =>
    // Whatever the relay asks for, it gets a connection to this one proxy.
    join(connect({ port, host: "127.0.0.1", allowHalfOpen: true }), channel),
  );
  // Without this process's environment, which holds the server's own secrets.
  const child = spawn(process.execPath, [`${FOLDER}proxy.mjs`], { env: {} });
  const settings = { allow, model, token, port: 0, host: "127.0.0.1" };
  const proxy = runProxy(child, settings, BUILD);

  const remove = async () => {
    removed.abort();
    clearInterval(renewing);
    link.fail(new Error("The sandbox was removed"));
    const kill = () => machine!.kill({ requestTimeoutMs: 5000 });
    await Promise.all([
      proxy.end(),
      // If this does not work, the machine ends by itself soon.
      machine && retry(kill, { times: 3 }).catch(() => {}),
    ]);
  };

  const startMachine = async () => {
    machine = await retry(
      () =>
        Machine.create(templateName(), {
          ...{ timeoutMs: lease, requestTimeoutMs: 20_000 },
          metadata: { buildmoot: name },
          lifecycle: { onTimeout: "kill" },
          network: { allowPublicTraffic: false, denyOut: ["0.0.0.0/0"] },
        }).catch((error: unknown) => {
          const isMissing =
            error instanceof SandboxError && error.statusCode === 404;
          throw isMissing ? new SandboxOutdated(BUILD) : error;
        }),
      { times: 4, signal },
    );
    const renew = () =>
      machine!.setTimeout(lease, { requestTimeoutMs: 10_000 });
    renewing = setInterval(
      () => void renew().catch(() => {}),
      lease / 6,
    ).unref();
    await retry(
      () =>
        machine!.commands.run(
          "setsid node /opt/buildmoot-relay/relay.mjs > /dev/null 2>&1 &",
          { user: "root", envs: { RELAY_SECRET: secret }, timeoutMs: 10_000 },
        ),
      { times: 3, signal },
    );
  };

  /** Opens a connection to the relay and goes on where the last one stopped. */
  const attach = async () => {
    const url = `wss://${machine!.getHost(8081)}/?received=${link.received}`;
    const socket = new WebSocket(url, {
      headers: {
        "e2b-traffic-access-token": machine!.trafficAccessToken!,
        "x-relay-secret": secret,
      },
      ...{ handshakeTimeout: 5000, maxPayload: MAX_MESSAGE },
      perMessageDeflate: false,
    });
    const timeUp = setTimeout(() => socket.terminate(), 10_000);
    await link.follow(socket).finally(() => clearTimeout(timeUp));
  };
  const reconnect = async () => {
    const since = performance.now();
    while (!removed.signal.aborted) {
      try {
        return await attach();
      } catch (error) {
        const isGone = async () =>
          !(await machine!.isRunning({ requestTimeoutMs: 5000 }));
        if (
          performance.now() - since > lease ||
          (await isGone().catch(() => false))
        )
          return link.fail(error as Error);
        await sleep(500, undefined, { signal: removed.signal }).catch(() => {});
      }
    }
  };

  /** Runs a program. The exit code comes once all of its output has been read. */
  const run = (
    command: string[],
    cwd: string,
    env: Record<string, string> = {},
  ) => {
    const base = {
      ...{ CI: "true", NO_PROXY: "proxy" },
      ...{ HTTPS_PROXY: "http://proxy:8080", HTTP_PROXY: "http://proxy:8080" },
    };
    const channel = link.open({ command, cwd, env: { ...base, ...env } });
    const abort = () => void channel.destroy();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const ended = new Promise<{ code: number; errors: string } | null>(
      (resolve) => {
        let exit: { code: number; errors: string } | null = null;
        channel.once("note", ({ code, errors }) => {
          exit = { code: Number(code), errors: String(errors).slice(-2000) };
          // Without a reader, the end of the output would never come.
          if (channel.readableFlowing === null) channel.resume();
        });
        channel.on("end", () => {
          resolve(exit);
          channel.destroy();
        });
        channel.on("close", () => {
          signal.removeEventListener("abort", abort);
          resolve(null);
        });
      },
    );
    return { channel, ended };
  };

  try {
    // Waits for both, so that nothing is still starting when a failure is cleaned up.
    for (const result of await Promise.allSettled([
      proxy.port.then((number) => void (port = number)),
      startMachine(),
    ]))
      if (result.status === "rejected") throw result.reason;
    signal.throwIfAborted();
    link.on("failed", (error: Error) => (failure ??= error));
    link.on("detached", () => void reconnect());
    await reconnect();
    signal.throwIfAborted();
    if (failure) throw failure;
  } catch (error) {
    await remove();
    throw error;
  }
  return {
    name,
    model: { url: "http://proxy:8080", token },
    remove,
    start(command, { cwd, env }) {
      const { channel, ended } = run(command, cwd, env);
      const closed = ended.then(
        (exit) => exit?.errors ?? "The connection to the sandbox ended",
      );
      return { input: channel, output: channel, closed };
    },
    async exec(
      script,
      { args = [], cwd = "/work", input, onOutput = () => {} } = {},
    ) {
      signal.throwIfAborted();
      const command = ["sh", "-c", script, "sh", ...args];
      const { channel, ended } = run(
        ["sh", "-c", 'exec "$@" 2>&1', "sh", ...command],
        cwd,
      );
      channel.setEncoding("utf8").on("data", onOutput);
      let problem: Error | undefined;
      if (input) feed(input, channel, (error) => (problem = error));
      else channel.end();
      const exit = await ended;
      signal.throwIfAborted();
      if (problem) throw problem;
      if (!exit) throw new Error("The connection to the sandbox ended");
      return exit.code;
    },
  };
}

/** Sends exactly as many bytes as the input has, and does not wait for its end. */
function feed(
  { size, stream }: Input,
  channel: Channel,
  onError: (error: Error) => void,
) {
  let missing = size;
  async function* bytes() {
    if (!missing) return;
    for await (const part of stream as AsyncIterable<Buffer>) {
      yield part.subarray(0, missing);
      if ((missing -= part.length) <= 0) return;
    }
  }
  // Leaving the stream before its end also counts as an error.
  stream.on("error", (error) => missing > 0 && onError(error));
  // A program may end before it has read everything. Its exit code then tells more.
  pipeline(bytes, channel, () => {});
}
