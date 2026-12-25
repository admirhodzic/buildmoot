import {
  readStep,
  readWork,
  type MergeJob,
  type MergeResult,
  type Pool,
} from "@buildmoot/db";
import { reportError } from "@buildmoot/shared";
import {
  ChangesTooLarge,
  collectChanges,
  openRepository,
  REPOSITORY,
  StartNotFound,
  type CheckoutContext,
} from "./checkout.ts";
import { findMarkers, openCode } from "./combine.ts";
import { RepositoryUnavailable } from "./github.ts";
import { SandboxOutdated, type Sandbox } from "./sandbox.ts";

const MAX_OUTPUT = 64 * 1024;

/**
 * Puts approved work together with the session's newest code in a new sandbox, and runs the project's
 * checks on the result. Changes nothing itself. Returns null if the runner was asked to stop.
 */
export async function runMerge(
  job: MergeJob,
  context: CheckoutContext & { pool: Pool },
): Promise<MergeResult | null> {
  const { pool, app, allow, minutes, stop, createSandbox } = context;
  const timeUp = AbortSignal.timeout(minutes * 60_000);
  const signal = AbortSignal.any([stop, timeUp]);
  let output = "";
  let sandbox: Sandbox | undefined;
  const failed = (problem: string): MergeResult => ({
    ...{ result: "problem", problem, output },
  });
  if (!app)
    return failed(
      "This server has no GitHub App key, so it cannot open repositories.",
    );
  /** Runs one of the project's own commands, and keeps the end of what it says. */
  const run = async (command: string) => {
    const code = await sandbox!.exec(command, {
      cwd: REPOSITORY,
      onOutput: (text) => (output = (output + text).slice(-MAX_OUTPUT)),
    });
    signal.throwIfAborted();
    if (code !== 0 && (await sandbox!.exec("true")) !== 0)
      throw new Error("The sandbox stopped working");
    return code;
  };
  try {
    const work = await readWork(pool, job.runId);
    // Work that is the first to join brings its own starting commit.
    const head = job.head
      ? await readStep(pool, job.head)
      : { commit: work.commit, patch: Buffer.alloc(0) };
    sandbox = await createSandbox({ allow, signal });
    await openRepository(sandbox, app, job, signal);
    const { base, conflicts, report } = await openCode(sandbox, head, work);
    if (conflicts.length)
      return { result: "conflict", files: conflicts, output: report };
    const markers = await findMarkers(sandbox, base);
    if (markers.length)
      return {
        result: "checks",
        output: `These files still have the markers of a conflict (<<<<<<< and >>>>>>>):\n${markers.join("\n")}`,
      };
    // Saved before any of the project's own code runs, so that this cannot change what joins.
    const changes = await collectChanges(sandbox, head.commit);
    if (job.setupCommand.trim()) {
      const code = await run(job.setupCommand);
      if (code !== 0)
        return failed(`The setup command failed with exit code ${code}.`);
      output = "";
    }
    const checked = job.checkCommand.trim() !== "";
    if (checked && (await run(job.checkCommand)) !== 0)
      return { result: "checks", output };
    return { result: "joined", checked, commit: head.commit, changes };
  } catch (error) {
    if (stop.aborted) return null;
    if (timeUp.aborted)
      return failed(
        `This took longer than ${minutes} minutes and was stopped.`,
      );
    if (error instanceof RepositoryUnavailable)
      return failed(
        "Buildmoot can no longer read this repository. Check its access on GitHub.",
      );
    if (error instanceof StartNotFound)
      return failed(
        "The commit that this session started from is no longer on the branch.",
      );
    if (error instanceof ChangesTooLarge)
      return failed(
        "All changes of this session together would be larger than 5 MB.",
      );
    if (error instanceof SandboxOutdated) return failed(error.message);
    reportError("runner", error, { merge: job.id });
    return failed("Something went wrong. You can approve this again.");
  } finally {
    await sandbox?.remove();
  }
}
