import type {
  CodeState,
  RunResult,
  SeenTask,
  SessionEvent,
  TaskFields,
} from "@buildmoot/shared";
import { workOf, type Run, type WorkState } from "./conversation.ts";

export interface Task extends TaskFields {
  id: string;
  version: number;
  /** Who created or last edited it, and when. */
  by: string;
  at: string;
  /** Of its newest run. Without one, no agent has worked on it. */
  status?: "active" | RunResult["status"];
  /** Whether a runner has that run. Before that it waits for its turn. */
  isTaken?: boolean;
  /** Whether that run's work is part of the session's newest code. */
  code?: CodeState;
  /** Who wants it to start as soon as the tasks that it waits for are done. */
  startBy?: string;
  /** Why it did not start by itself. */
  startProblem?: string;
  /** The newest approval, and the version that it was for. */
  approved?: { version: number; by: string };
}

/** Where a task stands, for people. */
export type Stage =
  /** Nobody has approved it as it is now. */
  | "draft"
  | "todo"
  /** Starts by itself later. */
  | "scheduled"
  | "queued"
  | "working"
  | "stopped"
  | "failed"
  /** Finished work, but not part of the session's code. */
  | Exclude<WorkState, "merged" | "unchanged" | "replaced">
  | "done";

/** `run` is the newest one of the task. */
export function stageOf(task: Task, run?: Run): Stage {
  const { status } = task;
  if (status === "active") return task.isTaken ? "working" : "queued";
  if (isFinished(task)) return "done";
  if (task.startBy) return "scheduled";
  if (status === "done") {
    const work = run && workOf(run);
    if (work === "merged" || work === "unchanged") return "done";
    return !work || work === "replaced" ? "review" : work;
  }
  return status ?? (needsApproval(task) ? "draft" : "todo");
}

/** Whether a task does not go on before a person decides something about finished work. */
export const needsPerson = (stage: Stage): boolean =>
  ["review", "asks", "conflict", "checks", "problem"].includes(stage);

/** Whether tasks that wait for this one can start. The server has the same rule. */
export const isFinished = ({ status, code }: Task): boolean =>
  status === "done" && code !== "separate";

/** Whether a person still has to approve this task before it can start. The server has the same rule. */
export const needsApproval = (task: Task): boolean =>
  task.approved?.version !== task.version &&
  task.status !== "active" &&
  !isFinished(task);

/** Whether a name stands for a file that another one means too, itself or as a folder around it. */
function overlap(a: string, b: string): boolean {
  const [x, y] = [a, b].map((name) =>
    name.replace(/^\.?\//, "").replace(/\/?\*{0,2}$/, ""),
  ) as [string, string];
  return x === y || !x || !y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/**
 * The other tasks that are at work now or could be at the same time as this one, and that are expected
 * to touch the same files.
 */
export function clashesOf(
  task: Task,
  tasks: Task[],
): { task: Task; files: string[] }[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  /** Whether `a` has to wait for `b`, also through others. Nothing waits in a circle. */
  const follows = (a: Task, b: Task): boolean =>
    a.waitsFor.some(
      (id) => id === b.id || (byId.has(id) && follows(byId.get(id)!, b)),
    );
  if (isFinished(task)) return [];
  return tasks.flatMap((other) => {
    if (other.id === task.id || isFinished(other)) return [];
    if (follows(task, other) || follows(other, task)) return [];
    const files = task.files.filter((a) =>
      other.files.some((b) => overlap(a, b)),
    );
    return files.length ? [{ task: other, files }] : [];
  });
}

export const asSeen = (tasks: Task[]): SeenTask[] =>
  tasks.map(({ id, version }) => ({ taskId: id, version }));
export interface TaskList {
  tasks: Task[];
  /** Who removed a task, by the task's id. */
  removed: Map<string, string>;
}

/** Works out the tasks and their order from the session's events, which must be in order. */
export function toTasks(events: SessionEvent[]): TaskList {
  let order: string[] = [];
  const tasks = new Map<string, Task>();
  const removed = new Map<string, string>();
  const runs = new Map<
    string,
    Pick<Task, "status" | "code" | "isTaken"> & { taskId?: string }
  >();
  const run = (runId: string, news: { taskId?: string; isTaken?: boolean }) =>
    runs.set(runId, { status: "active", ...runs.get(runId), ...news });
  const approve = (id: string, version: number, by: string) => {
    const task = tasks.get(id);
    if (task) tasks.set(id, { ...task, approved: { version, by } });
  };
  for (const { type, payload, actor, createdAt } of events) {
    if (type === "task.created") {
      const { taskId, runIds = [], ...fields } = payload;
      // An earlier request became this one, and that was not something the system decided.
      const by = actor.type === "system" ? fields.responsible : actor.id;
      const about = { id: taskId, version: 1, by: by ?? "", at: createdAt };
      tasks.set(taskId, { ...fields, ...about });
      order.push(taskId);
      for (const runId of runIds) run(runId, { taskId });
      if (runIds.length) approve(taskId, 1, by ?? "");
    }
    if (type === "task.changed") {
      const { taskId, ...fields } = payload;
      const about = { by: actor.id, at: createdAt };
      tasks.set(taskId, { ...tasks.get(taskId)!, ...fields, ...about });
    }
    if (type === "task.moved") {
      order = order.filter((id) => id !== payload.taskId);
      const to = payload.before === null ? -1 : order.indexOf(payload.before);
      order.splice(to < 0 ? order.length : to, 0, payload.taskId);
    }
    if (type === "task.removed") {
      order = order.filter((id) => id !== payload.taskId);
      removed.set(payload.taskId, actor.id);
    }
    if (type === "merge.finished" && payload.result === "joined") {
      const joined = runs.get(payload.runId);
      if (joined) joined.code = "latest";
    }
    if (type === "run.preparing" || type === "run.started")
      run(payload.runId, { isTaken: true });
    if (type === "task.start_requested" || type === "task.start_cancelled") {
      const { taskId } = payload;
      const isWanted = type === "task.start_requested";
      tasks.set(taskId, {
        ...tasks.get(taskId)!,
        startBy: isWanted ? actor.id : undefined,
        startProblem: isWanted ? undefined : (payload.problem ?? undefined),
      });
    }
    if (type === "run.requested" && tasks.has(payload.taskId ?? "")) {
      const task = tasks.get(payload.taskId!)!;
      const begun = { startBy: undefined, startProblem: undefined };
      tasks.set(task.id, { ...task, ...begun });
    }
    if (type === "plan.approved")
      for (const { taskId, version } of payload.tasks)
        approve(taskId, version, actor.id);
    // Whoever asks for a task to be done has approved it. A retry does again what was approved before.
    if (type === "run.requested" && payload.taskId && !payload.retryOf) {
      const task = tasks.get(payload.taskId);
      if (task && task.approved?.version !== task.version)
        approve(task.id, task.version, actor.id);
    }
    if (type === "run.requested")
      run(payload.runId, payload.taskId ? { taskId: payload.taskId } : {});
    if (type === "run.finished") {
      const { taskId } = runs.get(payload.runId) ?? {};
      const { status, code } = payload;
      runs.set(payload.runId, { taskId, status, code });
    }
  }
  // In the order the runs were requested, so the newest one of a task counts.
  for (const { taskId, ...state } of runs.values())
    if (taskId && tasks.has(taskId))
      Object.assign(tasks.get(taskId)!, { code: undefined, ...state });
  return { tasks: order.map((id) => tasks.get(id)!), removed };
}

/** What someone is writing. Lists are text with one entry a line. */
export interface Draft {
  title: string;
  description: string;
  checks: string;
  files: string;
  responsible: string;
  agentId: string;
  waitsFor: string[];
}
export type Field = keyof Draft;

export const toDraft = (task: TaskFields): Draft => ({
  title: task.title,
  description: task.description,
  checks: task.checks.join("\n"),
  files: task.files.join("\n"),
  responsible: task.responsible ?? "",
  agentId: task.agentId ?? "",
  waitsFor: task.waitsFor,
});
const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
export const toFields = (draft: Draft): TaskFields => ({
  title: draft.title.trim(),
  description: draft.description.trim(),
  checks: lines(draft.checks),
  files: lines(draft.files),
  responsible: draft.responsible || null,
  agentId: draft.agentId || null,
  waitsFor: draft.waitsFor,
});

/** A task that someone has open to edit. */
export interface Editing {
  /** Null for a new task. */
  id: string | null;
  /** The version that this person has seen, and what it says. */
  version: number;
  seen: Draft;
  draft: Draft;
  /** Fields that someone else changed too. The person has to choose before saving. */
  conflicts: Field[];
  /** Fields that someone else changed and this person had not touched. The draft has them now. */
  taken: Field[];
  /** The last other person whose change arrived while this was open. */
  by?: string;
}

export const edit = (task: Task): Editing => ({
  ...{ id: task.id, version: task.version, seen: toDraft(task) },
  ...{ draft: toDraft(task), conflicts: [], taken: [] },
});

const same = (a: Draft, b: Draft, field: Field) =>
  JSON.stringify(toFields(a)[field]) === JSON.stringify(toFields(b)[field]);

/** Brings in what someone else saved meanwhile, without losing what this person wrote. */
export function catchUp(editing: Editing, task: Task): Editing {
  if (task.version <= editing.version) return editing;
  const theirs = toDraft(task);
  const { seen } = editing;
  const draft = { ...editing.draft };
  const conflicts: Field[] = [];
  const taken = [...editing.taken];
  for (const field of Object.keys(theirs) as Field[]) {
    const isNews = !same(theirs, seen, field);
    if (same(theirs, draft, field)) continue;
    if (same(seen, draft, field) && !editing.conflicts.includes(field)) {
      Object.assign(draft, { [field]: theirs[field] });
      if (!taken.includes(field)) taken.push(field);
    } else if (isNews || editing.conflicts.includes(field))
      conflicts.push(field);
  }
  return {
    ...{ id: editing.id, version: task.version, seen: theirs, draft },
    ...{ conflicts, taken, by: task.by },
  };
}

/** Ends a conflict in the way the person chose. */
export const settle = (
  editing: Editing,
  field: Field,
  keep: "mine" | "theirs",
): Editing => ({
  ...editing,
  draft:
    keep === "mine"
      ? editing.draft
      : { ...editing.draft, [field]: editing.seen[field] },
  conflicts: editing.conflicts.filter((f) => f !== field),
});
