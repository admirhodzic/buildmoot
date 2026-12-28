import type { FileRef } from "./files.ts";
import type { Role } from "./roles.ts";
import type { TaskFields } from "./tasks.ts";

export interface Actor {
  type: "person" | "agent" | "system";
  id: string;
}

/** Every kind of event and what it carries. Add new kinds here. */
export interface EventPayloads {
  "session.created": { goal: string; withoutRepository?: boolean };
  /** A person chose this name, or Buildmoot made it from the first messages. */
  "session.named": { name: string };
  /** With a `runId` it is for the agent that does this run. Without one it is only for people. */
  "message.posted": {
    text: string;
    runId?: string;
    /** The agent drops what it is doing to read this. */
    urgent?: boolean;
    /** What came with it. */
    files?: FileRef[];
  };
  /** A file is new, or it has a new version. `version` counts 1, 2, 3… */
  "file.saved": {
    fileId: string;
    version: number;
    name: string;
    /** In bytes. */
    size: number;
    /** Whether people can edit it together. This never changes. */
    isText: boolean;
    /** The run in which an agent made this. */
    runId?: string;
    /** Everyone who edited the text since the version before. The actor is one of them. */
    editors?: string[];
    /** The earlier version that someone brought back. */
    restores?: number;
    /** It came with a message, which follows. */
    isAttached?: boolean;
  };
  "file.removed": { fileId: string };
  /** `quote` is the part of the text that it is about, or empty for all of it. */
  "file.commented": {
    commentId: string;
    fileId: string;
    version: number;
    quote: string;
    text: string;
  };
  "file.comment_resolved": { commentId: string };
  /** Added at the end of the list. */
  "task.created": TaskFields & {
    taskId: string;
    /** The runs that it had already, when it was made from a request from before there were tasks. */
    runIds?: string[];
  };
  /** Everything the task says now. `version` counts 1, 2, 3… and starts when it is created. */
  "task.changed": TaskFields & { taskId: string; version: number };
  /** It now stands in front of the task `before`, or at the end. */
  "task.moved": { taskId: string; before: string | null };
  "task.removed": { taskId: string };
  /** A person allowed these tasks to start, as they were in these versions. */
  "plan.approved": { tasks: SeenTask[] };
  /** It starts by itself as soon as the tasks that it waits for are done. "run.requested" follows then. */
  "task.start_requested": { taskId: string };
  /** It does not start by itself any more, because a person said so or because of a problem. */
  "task.start_cancelled": { taskId: string; problem: string | null };
  "run.requested": {
    runId: string;
    /** Runs from before there were tasks do not say. "task.created" does. */
    taskId?: string;
    /** The agent only drafts tasks and changes no code. Such a run has no task of its own. */
    plan?: boolean;
    /** Without one, the agent only works on the session's files. */
    repository?: string;
    task: string;
    /** What came with the request. */
    files?: FileRef[];
    /** Who does it. Runs from before there were several agents do not say, and were Claude's. */
    agent?: { id: string; name: string };
    retryOf: string | null;
    /** What the run may cost, in millionths of a dollar. Runs from before there were limits have none. */
    limit?: number;
    /** Only in old events, like the one of "run.started". */
    continues?: string | null;
    /** Earlier work on the same task, which this run starts with and improves. */
    revises?: string;
    /** What people want to be different about that work. */
    feedback?: string;
    /** The ids of the findings that people sent back with it. */
    findings?: string[];
    /** Why Buildmoot asked for this by itself, after a person had approved the earlier work. */
    because?: "conflict" | "checks";
    /** The work that this run only looks at. Such a run has no task of its own. */
    reviews?: string;
  };
  /** A runner has it. Before that it waits for its turn. */
  "run.preparing": { runId: string };
  /** All is in place and the agent begins. `commit` is where the session's code began, if it has any. */
  "run.started": {
    runId: string;
    commit?: string;
    /** The run whose work was the newest part of the code that it starts from. */
    continues?: string | null;
    /** Files in which the earlier work on this task does not fit the newest code. The agent resolves that. */
    conflicts?: string[];
  };
  /** A piece of what the agent wrote. Pieces that follow each other belong together. */
  "run.text": { runId: string; text: string };
  /** Something the agent does, such as a command. Sent again with the same `toolId` when it changes. */
  "run.tool": {
    runId: string;
    toolId: string;
    title: string;
    status: "running" | "done" | "failed";
    output: string;
  };
  /** The agent was given the message with the number `message`. */
  "run.message_delivered": { runId: string; message: number };
  /** What the run has cost so far, in millionths of a dollar. */
  "run.usage": { runId: string; cost: number };
  /** What the run has changed so far. The patch itself is not in the log. */
  "run.changed": { runId: string; changes: ChangeCount };
  "run.stop_requested": { runId: string };
  /** Only the owner can write to the agent and stop it, until it is unlocked. */
  "run.locked": { runId: string };
  "run.unlocked": { runId: string };
  /** The person `to` owns it now. Before that, it was the one who asked for it. */
  "run.handed_over": { runId: string; to: string };
  "run.finished": { runId: string } & RunResult &
    Partial<RunCost> & {
      /** Null when the agent's last changes could not be saved. Those of "run.changed" are kept then. */
      changes?: ChangeCount | null;
      /**
       * For finished work: "separate" is not part of the session's code before a person approves it.
       * "included" changed nothing that is not in there already. Before people approved work, "latest"
       * was the session's newest code. Runs from before that do not say, and were the latest.
       */
      code?: CodeState;
      /** The agent asks people something, and its work may not be complete. */
      asks?: boolean;
      /** What is different from the earlier work that it improved. */
      since?: ChangeCount;
      /** What a reviewing agent found. */
      findings?: Finding[];
      /** How many tasks it drafted. */
      tasks?: number;
      /** Files that the agent left but that could not be saved, and why. */
      unsaved?: { name: string; problem: string }[];
    };
  /** A person decided that nobody has to do anything about this. `runId` is the review's. */
  "finding.dismissed": { runId: string; findingId: string };
  /** A person approved this finished work. It waits for its turn to become part of the session's code. */
  "work.approved": { runId: string };
  "work.approval_withdrawn": { runId: string };
  /** A runner puts it together with the session's code. This can happen again if the runner stops. */
  "merge.started": { runId: string };
  "merge.finished": { runId: string } & MergeOutcome;
  /** A person approved the session's code up to the work of this run, and asked for a pull request. */
  "pull_request.requested": { runId: string; title: string };
  /** The changes are on GitHub, in a new pull request or added to the one the session had open. */
  "pull_request.opened": {
    runId: string;
    url: string;
    number: number;
    isNew: boolean;
  };
  "pull_request.failed": { runId: string; problem: string };
}
export type MergeOutcome =
  | {
      /** It is part of the session's code now. */
      result: "joined";
      /** Whether the project's check command ran, and succeeded. */
      checked: boolean;
      /** All of the session's code compared with `commit`. Null if there was nothing to add. */
      changes: ChangeCount | null;
      commit: string | null;
    }
  /** The rest did not join, and the session's code stays as it was. */
  | { result: "conflict"; files: string[] }
  | { result: "checks"; output: string }
  | { result: "problem"; problem: string; output?: string };

export interface Finding {
  id: string;
  file: string;
  /** In the file as the reviewed work left it. Null if it is about the whole file. */
  line: number | null;
  text: string;
}
/** A task in the version that a person saw. */
export interface SeenTask {
  taskId: string;
  version: number;
}
export type CodeState = "latest" | "included" | "separate";
export interface RunResult {
  status: "done" | "stopped" | "failed";
  /** What went wrong, in words for the people in the session. */
  problem: string | null;
}
export interface ChangeCount {
  files: number;
  added: number;
  removed: number;
}
export interface RunCost {
  /** What the model cost, in millionths of a dollar. */
  cost: number;
  /** How long the run had a sandbox. */
  sandboxSeconds: number;
}
export type EventType = keyof EventPayloads;

/** One entry in a session's log. `seq` counts 1, 2, 3… within the session, without gaps. */
export type SessionEvent = {
  [T in EventType]: {
    seq: number;
    actor: Actor;
    type: T;
    payload: EventPayloads[T];
    /** The `seq` of the event that led to this one. */
    causedBy: number | null;
    createdAt: string;
  };
}[EventType];

export interface PresentPerson {
  id: string;
  login: string;
}
/** What the backend sends on `WS /api/sessions/:id/live`. */
export interface LiveMessage {
  /** Everything new, in order. */
  events: SessionEvent[];
  /** Everyone who has the session open now. */
  present: PresentPerson[];
  /** What the reader may do now. */
  role: Role;
  /** There are more events, and they follow at once. */
  more: boolean;
}
