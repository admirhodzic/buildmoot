import type { ModelSettings } from "@buildmoot/shared";
import type { Network } from "../../../sandbox/addresses.mjs";
import { Readable, type Writable } from "node:stream";

/** What a script reads. The size tells it where the end is, because Docker sometimes does not. */
export interface Input {
  size: number;
  stream: Readable;
}
export const inputOf = (content: string | Buffer): Input => {
  const bytes = Buffer.from(content);
  const stream = Readable.from([bytes], { objectMode: false });
  return { size: bytes.length, stream };
};

export interface ExecOptions {
  /** Values for $1, $2… in the script, so that they are never read as code. */
  args?: string[];
  cwd?: string;
  input?: Input;
  onOutput?: (text: string) => void;
}

/** A program that keeps running in the sandbox while the runner talks to it. */
export interface SandboxProcess {
  input: Writable;
  output: Readable;
  /** Settles when the program ends. Gives the last lines of its error output. */
  closed: Promise<string>;
}

/** An isolated computer for one run. Docker on this computer or a hosted provider has it. */
export interface Sandbox {
  name: string;
  /** How programs inside reach the model. The token works only here and is not the real key. */
  model: { url: string; token: string };
  /** Runs a shell script and returns its exit code. */
  exec(script: string, options?: ExecOptions): Promise<number>;
  start(
    command: string[],
    options: { cwd: string; env: Record<string, string> },
  ): SandboxProcess;
  /** Removes the sandbox and everything in it. The last `onUsage` comes before this ends. */
  remove(): Promise<void>;
}

/** No sandbox could be made, for a reason that people should read. */
export class SandboxProblem extends Error {}

/** The sandbox was built from older files than this runner's, so its rules may not hold. */
export class SandboxOutdated extends SandboxProblem {
  constructor(command: string) {
    super(
      `This server's sandbox image is out of date. Its operator needs to run: npm run ${command}`,
    );
  }
}

/** What a sandbox has spent so far. */
export interface Usage {
  /** In millionths of a dollar. */
  spent: number;
  /** A request was refused because the limit is reached. */
  limited: boolean;
}

export interface SandboxOptions {
  /** The only hosts that can be reached from inside. */
  allow: string[];
  /** Stays outside the sandbox. Without it, programs inside cannot reach the model. */
  model?: {
    /** Which file in `sandbox/providers` says what is allowed and what it costs. */
    provider: string;
    key: string;
    url: string;
    /** What the proxy has to know about an open-weight model, for the provider "open". */
    open?: ModelSettings;
    /** Where an open-weight model may be. */
    network?: Network;
    /** What the sandbox may spend, in millionths of a dollar. */
    limit: number;
    onUsage: (usage: Usage) => void;
  };
  /** Stops whatever is running, for example when time is up. */
  signal: AbortSignal;
  /**
   * When a sandbox may be removed if its runner has crashed. With Docker, this counts from the start.
   * A hosted one ends by itself this long after its runner was last there.
   */
  lifetimeMs?: number;
}
