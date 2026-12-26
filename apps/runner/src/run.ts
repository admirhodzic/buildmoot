import { setTimeout as sleep } from "node:timers/promises";
import {
  closeRun,
  finishRun,
  isStopRequested,
  openKey,
  readConversation,
  readGiven,
  readJoined,
  readPlanning,
  readRequest,
  readRetriedMessages,
  readRunMessages,
  readSetback,
  readStep,
  readWork,
  recordChanges,
  recordProgress,
  RunEnded,
  takeFiles,
  type Changes,
  type Pool,
  type RunJob,
  type Vault,
} from "@buildmoot/db";
import {
  aKeyOf,
  dollars,
  isOpen,
  providerName,
  readPlan,
  readReview,
  reportError,
  type Finding,
  type Plan,
  type RunResult,
} from "@buildmoot/shared";
import type { Network } from "../../../sandbox/addresses.mjs";
import { AgentError } from "./acp.ts";
import type { AgentAdapter, AgentEvent } from "./agent.ts";
import type { AgentKind } from "./agents.ts";
import {
  ChangesTooLarge,
  collectChanges,
  ignoreLeftovers,
  openRepository,
  REPOSITORY,
  StartNotFound,
  type CheckoutContext,
} from "./checkout.ts";
import { openCode, type Opened } from "./combine.ts";
import {
  collectFiles,
  FILES,
  putFiles,
  type Given,
  type Made,
} from "./files.ts";
import { RepositoryUnavailable, type GitHubApp } from "./github.ts";
import {
  correctionPrompt,
  firstPrompt,
  messagePrompt,
  PLAN_FILE,
  planningPrompt,
  REVIEW_FILE,
  reviewPrompt,
  revisionPrompt,
  rulesFor,
} from "./prompt.ts";
import { SandboxOutdated, type Sandbox, type Usage } from "./sandbox.ts";

export interface RunContext extends CheckoutContext {
  pool: Pool;
  runnerId: string;
  /** Opens the workspaces' keys. Null when this server has no secret for that. */
  vault: Vault | null;
  /** Where a provider's API is. */
  urlOf: (provider: string) => string;
  /** Where open-weight models may be. */
  network?: Network;
  /** The programs that can do an agent's work. */
  kinds: Record<string, AgentKind>;
  /** How long an agent gets to stop by itself. */
  graceMs?: number;
}

/** A file that the agent writes for Buildmoot. */
interface Draft {
  file: string;
  /** What it is, in words for people and agents. */
  name: string;
  /** Takes what is in the file, or says what is wrong with it. */
  use: (text: string) => string | undefined;
}

/** The words with which an agent ends when it cannot go on without an answer. */
const ASKS = /^[\s*_#>-]*NEEDS A PERSON:/m;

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
  const { name, provider, endpoint } = job.agent;
  /** Whose key it is, for people. */
  const service = endpoint?.name ?? providerName(provider);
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
  /** The agent only looks at the code. Nothing that it changes is saved. */
  const isReader = job.isPlan || job.reviews !== null || job.agent.isReadOnly;
  const cwd = job.withoutRepository ? FILES : REPOSITORY;
  let opened: Opened | undefined; // stays empty without a repository
  const given: Given = new Map();
  let made: Made = { files: [], unsaved: [] };
  let plan: Plan | null = null;
  let findings: Finding[] | null = null;
  let answer = ""; // what the agent wrote since it last did something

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

  let grace: NodeJS.Timeout | undefined;
  let hasEnded = false;
  const endAgent = () => {
    if (hasEnded) return; // its work is being saved
    if (!agent) over.abort();
    agent?.interrupt();
    clearTimeout(grace);
    grace = setTimeout(() => over.abort(), context.graceMs ?? 10_000).unref();
  };
  const onUsage = (news: Usage) => {
    if (news.limited && !usage.limited) endAgent();
    usage = { spent: news.spent, limited: usage.limited || news.limited };
  };

  let lastGiven = job.requestSeq; // the last message that the agent has
  let hasTask = false;
  let giving: Promise<void> | null = null;
  /** Gives the agent every message that people sent it since. */
  const giveMessages = () =>
    (giving ??= (async () => {
      for (const message of await readRunMessages(pool, job, lastGiven)) {
        if (stopped || usage.limited) return;
        const files = await readGiven(pool, job.sessionId, message.files);
        const folder = `message-${message.seq}`;
        const names = files.length
          ? await putFiles(sandbox!, given, files, folder)
          : [];
        await agent!.send(messagePrompt({ ...message, names }), {
          interrupt: message.urgent,
        });
        lastGiven = message.seq;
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
        if (await closeRun(pool, runnerId, job, lastGiven)) return true;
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
    looking = collectChanges(sandbox!, opened!.base, { isWorking: true })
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

  let nextFiles = performance.now() + 20_000;
  let lookingForFiles: Promise<void> | null = null;
  /** Remembers the files as they are now, in case the sandbox is gone when the run is cut off. */
  const lookForFiles = () => {
    if (lookingForFiles || performance.now() < nextFiles) return;
    lookingForFiles = collectFiles(sandbox!, given)
      .then((news) => void (made = news))
      .catch(() => {}) // what counts is collected at the end
      .finally(() => {
        nextFiles = performance.now() + 20_000;
        lookingForFiles = null;
      });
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
            if (!isReader && opened) lookForChanges();
            if (!isReader) lookForFiles();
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
    void record({ type: "run.preparing", payload: {} });
    if (!app && !job.withoutRepository)
      throw new Problem(
        "This server has no GitHub App key, so it cannot open repositories.",
      );
    const kind = context.kinds[job.agent.kind];
    if (!kind) throw new Problem(`This server cannot run ${name} yet.`);
    if (isOpen(provider) && !endpoint)
      throw new Problem(
        `The model that ${name} used for this was removed. Ask again, and ${name} uses its new one.`,
      );
    const model = job.agent.model ?? endpoint?.model ?? kind.model;
    if (!model) throw new Problem(`${name} has no model.`);
    const key = await readKey();
    sandboxSince = performance.now();
    sandbox = await context.createSandbox({
      allow,
      model: {
        key,
        ...(endpoint
          ? {
              ...{ provider: "open", url: endpoint.url, open: endpoint },
              network: context.network,
            }
          : { provider, url: context.urlOf(provider) }),
        ...{ limit: job.limit, onUsage },
      },
      signal,
    });
    const commit = app && !job.withoutRepository && (await openCopy(app));
    await putFiles(sandbox, given, await takeFiles(pool, job), "given");
    // Shows the agent at once that it should not change this. What it does anyway is never saved.
    if (isReader)
      await sandbox.exec(`chmod -R a-w ${FILES} ${opened ? "." : ""}`, { cwd });
    signal.throwIfAborted();
    const conflicts = opened?.conflicts ?? [];
    await record({
      type: "run.started",
      payload: {
        ...(commit && { commit, continues: job.continues }),
        ...(conflicts.length && { conflicts }),
      },
    });
    agent = kind.start(sandbox, {
      ...{ cwd, model, endpoint },
      rules: rulesFor(job),
    });
    if (stopped) agent.interrupt();
    let task = firstPrompt(
      job,
      await readConversation(pool, job),
      await readRetriedMessages(pool, job),
    );
    if (job.revises)
      task += `\n\n${revisionPrompt(job, {
        ...{ conflicts, report: opened?.report ?? "" },
        setback: await readSetback(pool, job.revises),
        joined: conflicts.length
          ? await readJoined(pool, job.base, job.revises)
          : [],
      })}`;
    if (job.reviews)
      task += `\n\n${reviewPrompt(
        await readRequest(pool, job.reviews),
        await readJoined(pool, job.base),
      )}`;
    let draft: Draft | null = null;
    if (job.isPlan) {
      const planning = await readPlanning(pool, job);
      task += `\n\n${planningPrompt(planning)}`;
      draft = {
        ...{ file: PLAN_FILE, name: "plan" },
        use(text) {
          const read = text ? readPlan(text, planning) : null;
          if (typeof read === "string") return read;
          plan = read;
        },
      };
    }
    if (job.reviews)
      draft = {
        ...{ file: REVIEW_FILE, name: "review" },
        use(text) {
          if (!text) return "The file is missing.";
          const read = readReview(text);
          if (typeof read === "string") return read;
          findings = read;
        },
      };
    let corrections = 0;
    await untilAborted(agent.start({ cwd, task }), signal);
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
        answer += event.text;
        continue;
      }
      flush();
      if (event.type === "done") {
        if (event.reason !== "finished") return DONE[event.reason];
        if (draft && corrections < 2 && !stopped && !usage.limited) {
          const problem = draft.use(await readDraft(draft.file));
          if (problem) {
            corrections++;
            const message = correctionPrompt(draft, problem);
            await untilAborted(
              agent.send(message, { interrupt: false }),
              signal,
            );
            continue;
          }
        }
        if (!(await untilAborted(isFinished(), signal))) continue;
        const problem = draft?.use(await readDraft(draft.file));
        if (problem)
          throw new Problem(
            `${name} wrote a ${draft!.name} with a mistake: ${problem}`,
          );
        return DONE.finished;
      }
      mayHaveChanged = true;
      answer = "";
      const { id: toolId, title, status, output } = event;
      void record({
        type: "run.tool",
        payload: { toolId, title, status, output },
      });
    }
    throw new Error("The agent's events ended without a result");
  };

  /** Puts the session's code into the sandbox, with the earlier work on it. Returns its first commit. */
  const openCopy = async (app: GitHubApp): Promise<string> => {
    const newest = await openRepository(sandbox!, app, job, signal);
    const code = job.base
      ? await readStep(pool, job.base)
      : { commit: newest, patch: Buffer.alloc(0) };
    const earlier = job.revises ?? job.reviews;
    const work = earlier ? await readWork(pool, earlier) : undefined;
    if (work && !job.base) code.commit = work.commit;
    opened = await openCode(sandbox!, code, work);
    // A reviewer can also look at work that does not fit the newest code yet.
    if (job.reviews && opened.conflicts.length)
      opened = await openCode(
        ...([
          sandbox!,
          { commit: work!.commit, patch: work!.base },
          work,
        ] as const),
      );
    const { commit } = code;
    if (job.setupCommand.trim()) {
      let output = "";
      const code = await sandbox!.exec(job.setupCommand, {
        cwd: REPOSITORY,
        onOutput: (t) => (output = (output + t).slice(-2000)),
      });
      if (code !== 0)
        throw new Problem(
          `The setup command failed with exit code ${code}.\n${output}`,
        );
      await ignoreLeftovers(sandbox!);
    }
    return commit;
  };

  /** What the agent wrote into this file, or nothing if it is not there. */
  const readDraft = async (file: string) => {
    let text = "";
    const code = await sandbox!.exec('[ ! -e "$1" ] || head -c 1000000 "$1"', {
      args: [file],
      onOutput: (t) => (text += t),
    });
    if (code !== 0) throw new Error("The agent's file could not be read");
    return text;
  };

  const readKey = async () => {
    if (!context.vault)
      throw new Problem(
        `This server cannot open the workspace's ${service} key, because KEY_ENCRYPTION_KEY is not set.`,
      );
    const key = await openKey(pool, context.vault, job.id).catch(
      (error: unknown) => {
        reportError("runner", error, { run: job.id });
        throw new Problem(
          `This server can no longer open the workspace's ${service} key. An owner needs to add it again.`,
        );
      },
    );
    if (key) return key;
    throw new Problem(
      `This workspace needs ${aKeyOf(provider)}. An owner can add one, and then you can retry.`,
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
  hasEnded = true;
  clearTimeout(grace); // that time was for the agent, and not for saving its work
  flush();
  let changes: Changes | null = null;
  hasTask = false; // nothing new is given or looked for from here on
  if (agent && sandbox && !isReader && !lost && !signal.aborted) {
    try {
      await Promise.all([looking, lookingForFiles]);
      await agent.endCommands?.();
      made = await collectFiles(sandbox, given);
      if (opened) {
        changes = await collectChanges(sandbox, opened.base);
        if (job.revises && result.status === "done")
          changes.since = await collectChanges(sandbox, opened.tree);
      }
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
  if (result.status !== "done") plan = findings = null;
  const asks = ASKS.test(answer);
  await write((n) =>
    finishRun(pool, runnerId, job, n, {
      ...{ ...result, ...costs, ...made, changes, plan, findings },
      ...(asks && result.status === "done" && { asks }),
    }),
  );

  function explain(error: unknown): string {
    if (stop.aborted) return "The runner stopped while the agent was working.";
    if (timeUp.aborted)
      return `This took longer than ${minutes} minutes and was stopped.`;
    if (error instanceof Problem || error instanceof SandboxOutdated)
      return error.message;
    if (error instanceof ChangesTooLarge)
      return `${name} finished, but its changes are larger than 5 MB and could not be saved. Files that should not be saved belong in .gitignore.`;
    if (error instanceof StartNotFound)
      return "The commit that this session started from is no longer on the branch. Start a new session to work on the current code.";
    if (error instanceof RepositoryUnavailable)
      return "Buildmoot can no longer read this repository. Check its access on GitHub.";
    if (error instanceof AgentError && /authentication/i.test(error.message))
      return `${service} did not accept this workspace's API key. An owner can replace it, and then you can retry.`;
    if (error instanceof AgentError)
      return `${name} could not go on: ${error.message.slice(0, 500)}`;
    if (!stopped && !lost) reportError("runner", error, { run: job.id });
    if (sandboxDied)
      return `The sandbox stopped working. You can retry, and ${name} then starts again with everything that people asked for.`;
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
