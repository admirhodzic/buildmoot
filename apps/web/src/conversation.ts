import {
  FIRST_AGENT,
  type ChangeCount,
  type EventPayloads,
  type FileRef,
  type Finding as FoundProblem,
  type SessionEvent,
} from "@buildmoot/shared";
import { continues, toFileNote, type FileNote } from "./files.ts";

type Payload<T extends keyof EventPayloads> = EventPayloads[T];
export type Tool = Payload<"run.tool">;

/** An approval of a run's changes. It has a `url` once they are on GitHub, or a `problem`. */
export interface Publication
  extends
    Partial<Payload<"pull_request.opened">>,
    Partial<Payload<"pull_request.failed">> {
  runId: string;
  title: string;
  /** The id of the person who approved it. */
  by: string;
}

/** A problem that a reviewing agent found, and what people decided about it. */
export interface Finding extends FoundProblem {
  state: "open" | "sent" | "dismissed";
}

export interface Run extends Omit<
  Payload<"run.requested">,
  "agent" | "findings"
> {
  kind: "run";
  seq: number;
  /** The id of the person who asked for it. */
  by: string;
  at: string;
  /** The id of the person who owns it now. */
  owner: string;
  /** Whether only the owner can steer it. */
  isLocked: boolean;
  /** The name of the agent that does it. */
  agent: string;
  /** Null for runs from before there were several agents. */
  agentId: string | null;
  /** Whether a runner has it. Before that it waits for its turn. */
  isTaken: boolean;
  /** Whether the agent has begun. */
  hasStarted: boolean;
  commit?: string;
  stopping: boolean;
  /** The id of the person who stopped it first. */
  stoppedBy?: string;
  /** The newest that is known, also while the agent works. */
  changes?: ChangeCount;
  /** The versions that the agent made of the session's files. */
  made: FileRef[];
  /** In millionths of a dollar. */
  cost: number;
  /** Text and tools in the order they first appeared, without the answer. */
  steps: (string | Tool)[];
  /** The last thing the agent wrote, once it has ended. */
  answer?: string;
  end?: Payload<"run.finished">;
  /** The newest attempt to put the changes on GitHub. */
  publication?: Publication;
  /** Whether the session's code is as it was when this work joined, so that it can go to GitHub. */
  canPublish: boolean;
  /** Whether this is the newest attempt, and it did not succeed. */
  canRetry: boolean;
  /** Whether a person wrote what it says, instead of starting a task from the list. */
  isTyped: boolean;
  /** Whether no later run is about the same task. */
  isNewest: boolean;
  /** The conflicts that the agent got to resolve. */
  conflicts: string[];
  /** Who approved this work, and whether a runner combines it now. Undefined once that is over. */
  approval?: { by: string; at: string; isMerging: boolean };
  /** What became of the last approval. */
  merge?: Payload<"merge.finished"> & { by: string; at: string };
  /** Reviews of this work, oldest first. */
  reviewedBy: Run[];
  /** What this review found. */
  findings: Finding[];
}

/** What people can do with a run's work, or why they cannot. */
export type WorkState =
  /** A person has to look at it. */
  | "review"
  /** The agent asks something. */
  | "asks"
  /** Approved, and waiting for its turn. */
  | "approved"
  | "merging"
  | "merged"
  /** There was nothing to add to the session's code. */
  | "unchanged"
  /** It did not join. */
  | "conflict"
  | "checks"
  | "problem"
  /** Someone sent it back or started the task again. */
  | "replaced";

/** Undefined for runs without finished work of their own. */
export function workOf(run: Run): WorkState | undefined {
  const { end, merge, approval, isNewest } = run;
  if (end?.status !== "done" || run.plan || run.reviews) return undefined;
  if (merge?.result === "joined") return "merged";
  if (end.code !== "separate")
    return end.code === "included" ? "unchanged" : "merged";
  if (approval) return approval.isMerging ? "merging" : "approved";
  if (!isNewest) return "replaced";
  if (merge) return merge.result as "conflict" | "checks" | "problem";
  return end.asks ? "asks" : "review";
}
export interface Message {
  kind: "message";
  seq: number;
  by: string;
  at: string;
  text: string;
  files: FileRef[];
  /** The run whose agent this is for. Without one, it is only for people. */
  run?: Run;
  urgent: boolean;
  /** Whether the agent was given it. */
  isDelivered: boolean;
}
/** Something short that happened to a run's work. */
export interface Note {
  kind: "note";
  seq: number;
  /** Undefined if no person did it. */
  by?: string;
  at: string;
  run: Run;
  what:
    | "approved"
    | "withdrawn"
    | "pull request"
    | "locked"
    | "unlocked"
    | "handed over"
    | Payload<"merge.finished">["result"];
  merge?: Payload<"merge.finished">;
  /** Who owns the run after it was handed over. */
  to?: string;
}
/** Someone gave the session another name. */
export interface Renamed {
  kind: "renamed";
  seq: number;
  by: string;
  at: string;
  name: string;
}
/** One task's work in the session's code. */
export interface Step {
  run: Run;
  /** Who approved it. Before people did that, work joined by itself. */
  by?: string;
  at: string;
  /** Undefined for work from before there were checks. */
  checked?: boolean;
  /** All of the session's code after this step, compared with `commit`. */
  changes?: ChangeCount;
  commit?: string;
}
/** How many of a repository's steps have been sent to GitHub, and in which pull request the last ones are. */
export function published(steps: Step[]): {
  count: number;
  pullRequest?: Publication;
} {
  const last = steps.findLastIndex(({ run }) => run.publication?.url);
  return { count: last + 1, pullRequest: steps[last]?.run.publication };
}

export interface Conversation {
  items: (Run | Message | Note | FileNote | Renamed)[];
  runs: Run[];
  /** The session's code in each repository, oldest step first. */
  code: Map<string, Step[]>;
  cost: number;
  /** The runs that wait or work, oldest first. */
  active: Run[];
}

/** Works out what to show from the session's events, which must be in order. */
export function toConversation(events: SessionEvent[]): Conversation {
  const items: Conversation["items"] = [];
  const runs = new Map<string, Run>();
  const messages = new Map<number, Message>();
  const code: Conversation["code"] = new Map();
  const findings = new Map<string, Finding>();
  /** Something became part of the session's code, so that only this can go to GitHub now. */
  const join = (step: Step) => {
    const { repository } = step.run;
    if (!repository) return; // it left only files
    const steps = code.get(repository) ?? [];
    for (const { run } of steps) run.canPublish = false;
    step.run.canPublish = Boolean(step.changes?.files);
    code.set(repository, [...steps, step]);
  };
  for (const event of events) {
    const { type, payload, seq, actor, createdAt, causedBy } = event;
    const about = { seq, by: actor.id, at: createdAt };
    if (type === "message.posted") {
      const { text, runId, urgent = false, files = [] } = payload;
      const run = runId === undefined ? undefined : runs.get(runId);
      const to = { run, urgent, isDelivered: false };
      const message: Message = {
        ...{ kind: "message", ...about, text, files, ...to },
      };
      messages.set(seq, message);
      items.push(message);
      continue;
    }
    if (type === "session.named") {
      if (actor.type === "person")
        items.push({ kind: "renamed", ...about, name: payload.name });
      continue;
    }
    const fileNote = toFileNote(event);
    if (fileNote) {
      const last = items.at(-1);
      if (last?.kind === "file" && continues(last, fileNote)) {
        const versions = [last.versions![0], fileNote.versions![1]] as const;
        items[items.length - 1] = {
          ...last,
          at: createdAt,
          versions: [...versions],
        };
      } else items.push(fileNote);
      continue;
    }
    if (type === "run.message_delivered") {
      const message = messages.get(payload.message);
      if (message) message.isDelivered = true;
    }
    // Runs from before there were tasks do not say what they belong to.
    if (type === "task.created")
      for (const runId of payload.runIds ?? []) {
        const run = runs.get(runId);
        if (run) run.taskId = payload.taskId;
      }
    if (type === "finding.dismissed") {
      const finding = findings.get(payload.findingId);
      if (finding) finding.state = "dismissed";
    }
    if (type === "run.requested") {
      for (const id of payload.findings ?? []) {
        const finding = findings.get(id);
        if (finding) finding.state = "sent";
      }
      const run: Run = {
        kind: "run",
        ...about,
        ...payload,
        agent: payload.agent?.name ?? FIRST_AGENT.name,
        agentId: payload.agent?.id ?? null,
        ...{ owner: actor.id, isLocked: false },
        ...{ isTaken: false, hasStarted: false, made: [] },
        stopping: false,
        cost: 0,
        steps: [],
        canPublish: false,
        canRetry: false,
        isTyped:
          !payload.reviews &&
          (!payload.taskId ||
            (causedBy !== null &&
              events[causedBy - 1]?.type === "task.created")),
        isNewest: false,
        conflicts: [],
        reviewedBy: [],
        findings: [],
      };
      if (payload.reviews) runs.get(payload.reviews)?.reviewedBy.push(run);
      runs.set(payload.runId, run);
      items.push(run);
    }
    const run = "runId" in payload && runs.get(payload.runId!);
    if (!run) continue;
    if (type === "run.preparing") run.isTaken = true;
    if (type === "run.started") {
      run.isTaken = true;
      run.hasStarted = true;
      run.commit = payload.commit;
      run.continues = payload.continues ?? run.continues;
      run.conflicts = payload.conflicts ?? [];
    }
    if (type === "file.saved") {
      const { fileId, version } = payload;
      run.made.push({ fileId, version });
    }
    if (type === "run.stop_requested") {
      run.stopping = true;
      run.stoppedBy ??= actor.id;
    }
    if (type === "run.changed") run.changes = payload.changes;
    if (type === "run.usage") run.cost = payload.cost;
    if (type === "run.text") {
      const last = run.steps.at(-1);
      if (typeof last === "string")
        run.steps[run.steps.length - 1] = last + payload.text;
      else run.steps.push(payload.text);
    }
    if (type === "run.tool") {
      const i = run.steps.findIndex(
        (s) => typeof s === "object" && s.toolId === payload.toolId,
      );
      if (i < 0) run.steps.push(payload);
      else run.steps[i] = payload;
    }
    if (type === "run.finished") {
      run.end = payload;
      run.changes = payload.changes ?? run.changes;
      run.cost = payload.cost ?? run.cost;
      if (typeof run.steps.at(-1) === "string")
        run.answer = run.steps.pop() as string;
      run.findings = (payload.findings ?? []).map((f) => ({
        ...f,
        state: "open",
      }));
      for (const finding of run.findings) findings.set(finding.id, finding);
      // Before people approved work, it joined by itself.
      const { code = run.plan || run.reviews ? "included" : "latest" } =
        payload;
      if (payload.status === "done" && code === "latest")
        join({
          ...{ run, at: createdAt },
          ...{ changes: run.changes, commit: run.commit },
        });
    }
    const note = (what: Note["what"], news: Partial<Note> = {}) => {
      const by = actor.type === "person" ? actor.id : undefined;
      items.push({ kind: "note", ...about, by, run, what, ...news });
    };
    if (type === "run.locked" || type === "run.unlocked") {
      run.isLocked = type === "run.locked";
      note(run.isLocked ? "locked" : "unlocked");
    }
    if (type === "run.handed_over") {
      run.owner = payload.to;
      note("handed over", { to: payload.to });
    }
    if (type === "work.approved") {
      run.approval = { by: actor.id, at: createdAt, isMerging: false };
      run.merge = undefined;
      note("approved");
    }
    if (type === "work.approval_withdrawn") {
      run.approval = undefined;
      note("withdrawn");
    }
    if (type === "merge.started" && run.approval)
      run.approval = { ...run.approval, isMerging: true };
    if (type === "merge.finished") {
      const by = run.approval?.by ?? "";
      run.merge = { ...payload, by, at: createdAt };
      run.approval = undefined;
      if (payload.result === "joined" && payload.changes)
        join({
          ...{ run, by, at: createdAt, checked: payload.checked },
          ...{ changes: payload.changes, commit: payload.commit ?? undefined },
        });
      note(payload.result, { merge: payload });
    }
    if (type === "pull_request.requested")
      run.publication = { ...payload, by: actor.id };
    if (type === "pull_request.failed")
      run.publication = { ...run.publication!, ...payload };
    if (type === "pull_request.opened") {
      run.publication = { ...run.publication!, ...payload };
      note("pull request", { by: run.publication.by });
    }
  }
  const all = [...runs.values()];
  // By task. Runs from before there were tasks belong to the one that they tried again.
  const newest = new Map<string, Run>();
  const roots = new Map<string, string>();
  for (const run of all) {
    const { runId, retryOf } = run;
    const root = (retryOf && roots.get(retryOf)) || runId;
    roots.set(runId, root);
    const about = run.reviews && `review of ${run.reviews}`;
    newest.set(run.plan ? "plan" : about || (run.taskId ?? root), run);
  }
  for (const run of newest.values()) {
    run.isNewest = true;
    run.canRetry = run.end !== undefined && run.end.status !== "done";
  }
  return {
    ...{ items, code, runs: all },
    cost: all.reduce((sum, run) => sum + run.cost, 0),
    active: all.filter((run) => !run.end),
  };
}
