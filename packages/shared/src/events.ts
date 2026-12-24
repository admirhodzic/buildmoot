export interface Actor {
  type: "person" | "agent" | "system";
  id: string;
}

/** Every kind of event and what it carries. Add new kinds here. */
export interface EventPayloads {
  "session.created": { goal: string };
  /** With a `runId` it is for the agent that does this run. Without one it is only for people. */
  "message.posted": {
    text: string;
    runId?: string;
    /** The agent drops what it is doing to read this. */
    urgent?: boolean;
  };
  "run.requested": {
    runId: string;
    repository: string;
    task: string;
    retryOf: string | null;
    /** What the run may cost, in millionths of a dollar. Runs from before there were limits have none. */
    limit?: number;
    /** The run whose changes this one builds on. */
    continues?: string | null;
  };
  /** The code is in place and the agent begins. */
  "run.started": { runId: string; commit: string };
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
  /** The code as it is now, compared with the starting commit. The patch itself is not in the log. */
  "run.changed": { runId: string; changes: ChangeCount };
  "run.stop_requested": { runId: string };
  "run.finished": { runId: string } & RunResult &
    Partial<RunCost> & {
      /** Null when the agent's last changes could not be saved. Those of "run.changed" are kept then. */
      changes?: ChangeCount | null;
    };
  /** A person approved the changes of this run and asked for a pull request with them. */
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
  /** There are more events, and they follow at once. */
  more: boolean;
}
