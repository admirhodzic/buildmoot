import {
  createDockerSandbox,
  dockerProblem,
  dockerVersion,
  removeExpiredSandboxes,
} from "./docker.ts";
import type { Sandbox, SandboxOptions } from "./sandbox.ts";

/** Where this server's sandboxes are. */
export interface Sandboxes {
  createSandbox: (options: SandboxOptions) => Promise<Sandbox>;
  /** What one costs, in millionths of a dollar for a second. */
  price: number;
  /** Says why sandboxes may not start or may be unsafe, or returns null. */
  findProblem: () => Promise<string | null>;
  /** Removes sandboxes that outlived their time because a runner crashed. */
  removeExpired: () => Promise<void>;
}

/** Whether a version is at least the one that is needed. */
const isAtLeast = (version: string, needed: string) =>
  version.localeCompare(needed, "en", { numeric: true }) >= 0;
const NODE = "22.19.0";

/** The server's operator chooses with SANDBOX_PROVIDER. */
export async function sandboxesOf(env: NodeJS.ProcessEnv): Promise<Sandboxes> {
  const provider = env.SANDBOX_PROVIDER || "docker";
  if (provider === "docker")
    return {
      ...{ createSandbox: createDockerSandbox, price: 0 },
      findProblem: () =>
        dockerVersion().then(
          dockerProblem,
          () => "Docker is not available, so sandboxes cannot start",
        ),
      removeExpired: removeExpiredSandboxes,
    };
  if (provider !== "e2b")
    throw new Error(`SANDBOX_PROVIDER is "docker" or "e2b", not "${provider}"`);
  if (!env.E2B_API_KEY)
    throw new Error("SANDBOX_PROVIDER=e2b also needs E2B_API_KEY");
  if (!isAtLeast(process.versions.node, NODE))
    throw new Error(
      `SANDBOX_PROVIDER=e2b needs Node.js ${NODE} or newer, and this is ${process.versions.node}`,
    );
  // Only now, because its client does not support older versions of Node.js.
  const { createE2BSandbox, findE2BProblem, PRICE } = await import("./e2b.ts");
  return {
    ...{ createSandbox: createE2BSandbox, price: PRICE },
    findProblem: findE2BProblem,
    removeExpired: async () => {}, // they end by themselves
  };
}
