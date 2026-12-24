import { setTimeout as sleep } from "node:timers/promises";
import {
  closeRun,
  finishRun,
  isStopRequested,
  openKey,
  readConversation,
  readFinishedWork,
  readRetriedMessages,
  readRunMessages,
  recordChanges,
  recordProgress,
  RunEnded,
  type Changes,
  type Pool,
  type RunJob,
  type Vault,
} from "@buildmoot/db";
import { dollars, reportError, type RunResult } from "@buildmoot/shared";
import { AgentError } from "./acp.ts";
import type { AgentAdapter, AgentEvent } from "./agent.ts";
import {
  ChangesTooLarge,
  collectChanges,
  ignoreLeftovers,
  openRepository,
  REPOSITORY,
  restoreWork,
  StartNotFound,
  type CheckoutContext,
} from "./checkout.ts";
import { RepositoryUnavailable } from "./github.ts";
import { firstPrompt, messagePrompt, rulesFor } from "./prompt.ts";
import { SandboxOutdated, type Sandbox, type Usage } from "./sandbox.ts";

export interface RunContext extends CheckoutContext {
  pool: Pool;
  runnerId: string;
  /** Opens the workspaces' keys. Null when this server has no secret for that. */
  vault: Vault | null;
  anthropicUrl: string;
  createAgent: (
    sandbox: Sandbox,
    options: { cwd: string; rules: string },
  ) => AgentAdapter;
  /** How long an agent gets to stop by itself. */
  graceMs?: number;
}

/** Something that people in the session should read. */
class Problem extends Error {}

const DONE: Record<(AgentEvent & { type: "done" })["reason"], RunResult> = {
  finished: { status: "done", problem: null },
  stopped: { status: "stopped", problem: null },
  limit: {
    status: "failed",
    problem: "The agent reached its limit before it finished.",
  },
  refused: { status: "failed", problem: "The agent declined this task." },
};

/** Does a task with an agent in a new sandbox, and writes what happens to the session's log. */
export async function runAgent(
  job: RunJob,
  context: RunContext,
): Promise<void> {
  const { pool, runnerId, app, allow, minutes, stop } = context;
  const timeUp = AbortSignal.timeout(minutes * 60_000);
  const over = new AbortController(); // ends everything at once
  const signal = AbortSignal.any([stop, timeUp, over.signal]);
  let stopped = false;
  let usage: Usage = { spent: 0, limited: false };
  let recorded = 0;
  let sandboxSince: number | undefined;
  let lost = false; // the run is no longer this runner's
  let agent: AgentAdapter | undefined;
  let sandbox: Sandbox | undefined;
  let commit = "";

  let step = 0;
  let writing = Promise.resolve();
  /** Writes one after another. The database may go away for a moment, so it tries for a while. */
  const write = (work: (step: number) => Promise<void>) => {
    const number = ++step;
    writing = writing.then(async () => {
      for (let attempt = 1; !lost; attempt++) {
        try {
          return await work(number);
        } catch (error) {
          if (error instanceof RunEnded) lost = true;
          else if (attempt === 10)
            reportError("runner", error, { run: job.id });
          if (lost || attempt === 10) return over.abort();
          await sleep(attempt * 500);
        }
      }
    });
    return writing;
  };
  const record = (progress: Parameters<typeof recordProgress>[4]) =>
    write((n) => recordProgress(pool, runnerId, job, n, progress));

  // Agents write a few letters at a time. Collecting them keeps the log short.
  let text = "";
  const flush = () => {
    if (text) void record({ type: "run.text", payload: { text } });
    text = "";
  };

  const endAgent = () => {
    if (!agent) over.abort();
    agent?.interrupt();
    setTimeout(() => over.abort(), context.graceMs ?? 10_000).unref();
  };
  const onUsage = (news: Usage) => {
    if (news.limited && !usage.limited) endAgent();
    usage = { spent: news.spent, limited: usage.limited || news.limited };
  };

  let given = job.requestSeq; // the last message that the agent has
  let hasTask = false;
  let giving: Promise<void> | null = null;
  /** Gives the agent every message that people sent it since. */
  const giveMessages = () =>
    (giving ??= (async () => {
      for (const message of await readRunMessages(pool, job, given)) {
        if (stopped || usage.limited) return;
        await agent!.send(messagePrompt(message), {
          interrupt: message.urgent,
        });
        given = message.seq;
        flush();
        void record({
          type: "run.message_delivered",
          payload: { message: message.seq },
        });
      }
    })().finally(() => (giving = null)));
  /** Whether the agent has nothing left to do. From then on nobody can send it anything. */
  const isFinished = async () => {
    for (let attempt = 1; !stopped && !usage.limited; attempt++) {
      try {
        await giving?.catch(() => {});
        await giveMessages();
        if (agent!.isWorking()) return false;
        if (await closeRun(pool, runnerId, job, given)) return true;
      } catch (error) {
        if (error instanceof RunEnded) lost = true;
        if (lost || attempt >= 10) throw error;
        await sleep(attempt * 500, undefined, { signal });
      }
    }
    return true;
  };

  let mayHaveChanged = false;
  let nextLook = 0;
  let looking: Promise<void> | null = null;
  let seen: Buffer | undefined;
  /** Saves the code as it is now, if it is time for that and something is different. */
  const lookForChanges = () => {
    const now = performance.now();
    // Also looks when the agent says nothing, because a long command can write files too.
    if (
      looking ||
      now < nextLook ||
      (!mayHaveChanged && now < nextLook + 12_000)
    )
      return;
    mayHaveChanged = false;
    looking = collectChanges(sandbox!, commit, { isWorking: true })
      .then((changes) => {
        // Large changes are saved less often.
        nextLook =
          performance.now() + Math.max(2000, changes.patch.length / 100);
        if (changes.patch.equals(seen ?? Buffer.alloc(0))) return;
        seen = changes.patch;
        void write((n) => recordChanges(pool, runnerId, job, n, changes));
      })
      // For example because a file disappeared at that moment. What counts is collected at the end.
      .catch(() => void (nextLook = performance.now() + 2000))
      .finally(() => (looking = null));
  };

  const watching = new AbortController();
  const watch = async () => {
    while (!watching.signal.aborted) {
      await sleep(1000, undefined, { signal: watching.signal });
      flush();
      if (usage.spent > recorded) {
        recorded = usage.spent;
        void record({ type: "run.usage", payload: { cost: recorded } });
      }
      if (stopped) continue;
      try {
        if (!(await isStopRequested(pool, runnerId, job))) {
          // Not waited for, so that people can always stop. What fails is tried again.
          if (hasTask) {
            void giveMessages().catch(() => {});
            lookForChanges();
          }
          continue;
        }
      } catch (error) {
        if (!(error instanceof RunEnded)) continue; // try again in a second
        lost = true;
        over.abort();
        return;
      }
      stopped = true;
      endAgent();
    }
  };
  const watcher = watch().catch(() => {}); // ends by being told to

  const work = async (): Promise<RunResult> => {
    if (!app)
      throw new Problem(
        "This server has no GitHub App key, so it cannot open repositories.",
      );
    const key = await readKey();
    sandboxSince = performance.now();
    sandbox = await context.createSandbox({
      allow,
      anthropic: { key, url: context.anthropicUrl, limit: job.limit, onUsage },
      signal,
    });
    commit = await openRepository(sandbox, app, job, signal);
    if (job.continues) {
      const work = await readFinishedWork(pool, job.continues);
      await restoreWork(sandbox, work);
      commit = work.commit;
    }
    if (job.setupCommand.trim()) {
      let output = "";
      const code = await sandbox.exec(job.setupCommand, {
        cwd: REPOSITORY,
        onOutput: (t) => (output = (output + t).slice(-2000)),
      });
      if (code !== 0)
        throw new Problem(
          `The setup command failed with exit code ${code}.\n${output}`,
        );
      await ignoreLeftovers(sandbox);
    }
    signal.throwIfAborted();
    await record({ type: "run.started", payload: { commit } });
    agent = context.createAgent(sandbox, {
      cwd: REPOSITORY,
      rules: rulesFor(job.owner),
    });
    if (stopped) agent.interrupt();
    const task = firstPrompt(
      job,
      await readConversation(pool, job),
      await readRetriedMessages(pool, job),
    );
    await untilAborted(agent.start({ cwd: REPOSITORY, task }), signal);
    hasTask = true;
    mayHaveChanged = true; // there can be earlier changes already
    const events = agent.events();
    signal.addEventListener("abort", () =>
      (
        events as AsyncIterable<AgentEvent> & { destroy?: (e: Error) => void }
      ).destroy?.(new Error("aborted")),
    );
    for await (const event of events) {
      if (event.type === "text") {
        text += event.text;
        continue;
      }
      flush();
      if (event.type === "done") {
        if (event.reason !== "finished") return DONE[event.reason];
        if (await untilAborted(isFinished(), signal)) return DONE.finished;
        continue;
      }
      mayHaveChanged = true;
      const { id: toolId, title, status, output } = event;
      void record({
        type: "run.tool",
        payload: { toolId, title, status, output },
      });
    }
    throw new Error("The agent's events ended without a result");
  };

  const readKey = async () => {
    if (!context.vault)
      throw new Problem(
        "This server cannot open the workspace's Anthropic key, because KEY_ENCRYPTION_KEY is not set.",
      );
    const key = await openKey(pool, context.vault, job.id).catch(
      (error: unknown) => {
        reportError("runner", error, { run: job.id });
        throw new Problem(
          "This server can no longer open the workspace's Anthropic key. An owner needs to add it again.",
        );
      },
    );
    if (key) return key;
    throw new Problem(
      "This workspace has no Anthropic key. An owner can add one, and then you can retry.",
    );
  };

  let sandboxDied = false;
  const isSandboxGone = async () => {
    if (!sandbox || signal.aborted) return false;
    const answer = sandbox.exec("true").catch(() => 1);
    return (await Promise.race([answer, sleep(5000, 1)])) !== 0;
  };

  let result: RunResult;
  try {
    result = await work();
  } catch (error) {
    sandboxDied = await isSandboxGone();
    result = { status: "failed", problem: explain(error) };
  }
  flush();
  let changes: Changes | null = null;
  hasTask = false; // nothing new is given or looked for from here on
  if (agent && sandbox && !lost && !signal.aborted) {
    try {
      await looking;
      changes = await collectChanges(sandbox, commit);
    } catch (error) {
      // Work that nobody can get at is not done.
      if (result.status === "done")
        result = { status: "failed", problem: explain(error) };
    }
  }
  watching.abort();
  await Promise.all([watcher, sandbox?.remove()]);
  // Only now is it certain what was spent, and whether that is why the agent ended.
  if (stopped) result = { status: "stopped", problem: null };
  else if (usage.limited)
    result = {
      status: "failed",
      problem: `This run reached its ${dollars(job.limit)} spending limit and was stopped. An owner can raise the limit, and then you can retry.`,
    };
  const sandboxSeconds = sandboxSince
    ? Math.ceil((performance.now() - sandboxSince) / 1000)
    : 0;
  const costs = { cost: usage.spent, sandboxSeconds };
  await write((n) =>
    finishRun(pool, runnerId, job, n, { ...result, ...costs, changes }),
  );

  function explain(error: unknown): string {
    if (stop.aborted) return "The runner stopped while the agent was working.";
    if (timeUp.aborted)
      return `This took longer than ${minutes} minutes and was stopped.`;
    if (error instanceof Problem || error instanceof SandboxOutdated)
      return error.message;
    if (error instanceof ChangesTooLarge)
      return "Claude finished, but its changes are larger than 5 MB and could not be saved. Files that should not be saved belong in .gitignore.";
    if (error instanceof StartNotFound)
      return "The commit that this session started from is no longer on the branch. Start a new session to work on the current code.";
    if (error instanceof RepositoryUnavailable)
      return "Buildmoot can no longer read this repository. Check its access on GitHub.";
    if (error instanceof AgentError && /authentication/i.test(error.message))
      return "Anthropic did not accept this workspace's API key. An owner can replace it, and then you can retry.";
    if (error instanceof AgentError)
      return `Claude could not go on: ${error.message.slice(0, 500)}`;
    if (!stopped && !lost) reportError("runner", error, { run: job.id });
    if (sandboxDied)
      return "The sandbox stopped working. You can retry, and Claude then starts again with everything that people asked for.";
    return "Something went wrong while the agent was working.";
  }
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("aborted"));
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject);
  });
}
