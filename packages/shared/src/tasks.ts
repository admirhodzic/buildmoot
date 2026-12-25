/** What people decide about a task. */
export interface TaskFields {
  title: string;
  description: string;
  /** What must be true when it is done. */
  checks: string[];
  /** The id of the one person who sees to it. */
  responsible: string | null;
  agentId: string | null;
  /** The ids of the tasks that must be done before it can start. */
  waitsFor: string[];
  /** The files it is expected to touch. */
  files: string[];
}

const MAX_TITLE = 120;

/** Turns a request to an agent into a task. The description is empty if the title already says it all. */
export function taskFrom(
  request: string,
  agentName: string,
): Pick<TaskFields, "title" | "description"> {
  const text = request.trim();
  const mention = new RegExp(`^@${agentName}(?![\\w-])[,:]?\\s*`, "i");
  const line = text
    .replace(mention, "")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
  const letters = [...line];
  const isShort = letters.length <= MAX_TITLE;
  return {
    title:
      (isShort ? line : `${letters.slice(0, MAX_TITLE - 1).join("")}…`) ||
      "Task",
    description: isShort && !text.includes("\n") ? "" : text,
  };
}

/**
 * The ids of tasks that wait for each other in a circle, beginning and ending with `id`, or null.
 * None of them could ever start.
 */
export function findCircle(
  waitsFor: ReadonlyMap<string, readonly string[]>,
  id: string,
): string[] | null {
  const seen = new Set<string>();
  const search = (at: string, path: string[]): string[] | null => {
    for (const next of waitsFor.get(at) ?? []) {
      if (next === id) return [...path, id];
      if (seen.has(next)) continue;
      seen.add(next);
      const found = search(next, [...path, next]);
      if (found) return found;
    }
    return null;
  };
  return search(id, [id]);
}

/** Says which tasks wait for each other, in words for people. */
export const explainCircle = (titles: string[]): string =>
  titles.length === 2
    ? "A task cannot wait for itself."
    : `These tasks would wait for each other, so none could start: ${titles.map((t) => `“${t}”`).join(" → ")}.`;
