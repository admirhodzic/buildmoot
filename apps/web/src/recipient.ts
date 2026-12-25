import type { Run } from "./conversation.ts";

/** A message that starts a task of its own. */
export const NEW_TASK = "new";

/**
 * Where a message to an agent goes. "unclear" and "ended" need a choice before it can be sent: the
 * agent has several runs, or the chosen one is over.
 */
export type Recipient =
  { kind: "run"; run: Run } | { kind: typeof NEW_TASK | "unclear" | "ended" };

/**
 * `runs` are the ones that the agent has now. `choice` is one of their ids or NEW_TASK, or undefined as
 * long as nothing was chosen or shown.
 */
export function recipientOf(runs: Run[], choice?: string): Recipient {
  if (choice === NEW_TASK) return { kind: NEW_TASK };
  if (choice) {
    const run = runs.find(({ runId }) => runId === choice);
    return run ? { kind: "run", run } : { kind: "ended" };
  }
  if (!runs[0]) return { kind: NEW_TASK };
  return runs[1] ? { kind: "unclear" } : { kind: "run", run: runs[0] };
}

/** What people know a run by. */
export function nameOf(
  { taskId, plan, task }: Pick<Run, "taskId" | "plan" | "task">,
  tasks: { id: string; title: string }[],
): string {
  if (plan) return "Drafting a plan";
  const index = tasks.findIndex((t) => t.id === taskId);
  if (index >= 0) return `${index + 1}. “${tasks[index]!.title}”`;
  const line = task.trim().split("\n")[0]!;
  return `“${line.length > 60 ? `${line.slice(0, 60)}…` : line}”`;
}
