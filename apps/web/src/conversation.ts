import type {
  ChangeCount,
  EventPayloads,
  SessionEvent,
} from "@buildmoot/shared";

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

export interface Run extends Payload<"run.requested"> {
  kind: "run";
  seq: number;
  /** The id of the person who asked for it. */
  by: string;
  at: string;
  commit?: string;
  stopping: boolean;
  /** The id of the person who stopped it first. */
  stoppedBy?: string;
  /** The newest that is known, also while the agent works. */
  changes?: ChangeCount;
  /** In millionths of a dollar. */
  cost: number;
  /** Text and tools in the order they first appeared, without the answer. */
  steps: (string | Tool)[];
  /** The last thing the agent wrote, once it has ended. */
  answer?: string;
  end?: Payload<"run.finished">;
  /** The newest attempt to put the changes on GitHub. */
  publication?: Publication;
  /** Whether a person can approve these changes. Newer finished work replaces older. */
  canPublish: boolean;
}
export interface Message {
  kind: "message";
  seq: number;
  by: string;
  at: string;
  text: string;
  /** The run whose agent this is for. Without one, it is only for people. */
  run?: Run;
  urgent: boolean;
  /** Whether the agent was given it. */
  isDelivered: boolean;
}
export interface Conversation {
  items: (Run | Message)[];
  cost: number;
  /** The run that is waiting or working. A session has one at most. */
  active?: Run;
  /** The newest run, which is the only one that can be retried. */
  latest?: Run;
  /** The newest one that was opened or added to. */
  pullRequest?: Publication;
}

/** Works out what to show from the session's events, which must be in order. */
export function toConversation(events: SessionEvent[]): Conversation {
  const items: Conversation["items"] = [];
  const runs = new Map<string, Run>();
  const messages = new Map<number, Message>();
  /** The newest finished run by repository. */
  const finished = new Map<string, Run>();
  let pullRequest: Publication | undefined;
  for (const { type, payload, seq, actor, createdAt } of events) {
    const about = { seq, by: actor.id, at: createdAt };
    if (type === "message.posted") {
      const { text, runId, urgent = false } = payload;
      const run = runId === undefined ? undefined : runs.get(runId);
      const to = { run, urgent, isDelivered: false };
      const message: Message = { kind: "message", ...about, text, ...to };
      messages.set(seq, message);
      items.push(message);
      continue;
    }
    if (type === "run.message_delivered") {
      const message = messages.get(payload.message);
      if (message) message.isDelivered = true;
    }
    if (type === "run.requested") {
      const run: Run = {
        kind: "run",
        ...about,
        ...payload,
        stopping: false,
        cost: 0,
        steps: [],
        canPublish: false,
      };
      runs.set(payload.runId, run);
      items.push(run);
    }
    const run = "runId" in payload && runs.get(payload.runId!);
    if (!run) continue;
    if (type === "run.started") run.commit = payload.commit;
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
      if (payload.status === "done") {
        const older = finished.get(run.repository);
        if (older) older.canPublish = false;
        finished.set(run.repository, run);
        run.canPublish = Boolean(run.changes?.files);
      }
    }
    if (type === "pull_request.requested")
      run.publication = { ...payload, by: actor.id };
    if (type === "pull_request.failed")
      run.publication = { ...run.publication!, ...payload };
    if (type === "pull_request.opened") {
      run.publication = { ...run.publication!, ...payload };
      pullRequest = run.publication;
    }
  }
  const all = [...runs.values()];
  return {
    items,
    cost: all.reduce((sum, run) => sum + run.cost, 0),
    active: all.find((run) => !run.end),
    latest: all.at(-1),
    pullRequest,
  };
}
