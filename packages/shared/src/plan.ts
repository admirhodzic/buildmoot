import { explainCircle, findCircle, type TaskFields } from "./tasks.ts";

/** What an agent has to know to draft a plan, besides the code. */
export interface Planning {
  goal: string;
  /** The person who asked. New tasks are theirs until people decide otherwise. */
  responsible: string;
  /** Who can do tasks. */
  agents: { id: string; name: string }[];
  /** The session's tasks in their order. */
  tasks: (TaskFields & {
    id: string;
    /** Whether it is from an earlier draft, and nobody has changed, approved or started it. */
    isDraft: boolean;
    isDone: boolean;
  })[];
}
export interface Plan {
  tasks: (TaskFields & { id: string })[];
  /** The ids of tasks from an earlier draft that this one replaces. */
  replaces: string[];
}

/** What agents call the tasks that are there already. */
export const planId = (index: number): string => `T${index + 1}`;

const MAX_TASKS = 30;
/** What is wrong with a file, in words for the agent that wrote it. */
export class Wrong extends Error {}
export function parsed<T>(read: () => T): T | string {
  try {
    return read();
  } catch (error) {
    if (error instanceof Wrong) return error.message;
    if (error instanceof SyntaxError)
      return `This is not valid JSON: ${error.message}`;
    throw error;
  }
}

/** Reads the file that an agent wrote. Returns what is wrong with it, in words for the agent. */
export const readPlan = (text: string, planning: Planning): Plan | string =>
  parsed(() => parse(text, planning));

function parse(json: string, { agents, tasks, responsible }: Planning): Plan {
  const file = objectOf(JSON.parse(json), "The file");
  const existing = new Map(tasks.map((task, i) => [planId(i), task]));
  const replaces = textsOf(file.replaces, "replaces", 200).map((name) => {
    const task = existing.get(name);
    if (!task) throw new Wrong(`"replaces": there is no task ${name}.`);
    if (!task.isDraft)
      throw new Wrong(`"replaces": ${name} is not a draft, so it has to stay.`);
    return task.id;
  });
  if (!Array.isArray(file.tasks) || !file.tasks.length)
    throw new Wrong('"tasks" has to be a list with at least one task.');
  if (file.tasks.length > MAX_TASKS)
    throw new Wrong(`More than ${MAX_TASKS} tasks are too many. Combine some.`);

  const items = file.tasks.map((value, i) => {
    const item = objectOf(value, `Task number ${i + 1}`);
    return { item, name: textOf(item.id, `The "id" of task ${i + 1}`, 50) };
  });
  const ids = new Map<string, string>();
  for (const [name, task] of existing)
    if (!replaces.includes(task.id)) ids.set(name, task.id);
  for (const { name } of items) {
    if (ids.has(name) || existing.has(name))
      throw new Wrong(`The id ${name} is used twice.`);
    ids.set(name, crypto.randomUUID());
  }
  const result = items.map(({ item, name }) => {
    const say = (field: string) => `The "${field}" of ${name}`;
    const agent = agents.find(
      (a) => a.name.toLowerCase() === String(item.agent).toLowerCase(),
    );
    if (!agent)
      throw new Wrong(
        `${say("agent")} has to be one of: ${agents.map((a) => a.name).join(", ")}.`,
      );
    return {
      id: ids.get(name)!,
      title: textOf(item.title, say("title"), 200).replace(/\s+/g, " "),
      description: textOf(
        item.description ?? "",
        say("description"),
        20_000,
        0,
      ),
      checks: textsOf(item.checks, say("checks"), 50),
      files: textsOf(item.files, say("files"), 200),
      responsible,
      agentId: agent.id,
      waitsFor: textsOf(item.waitsFor, say("waitsFor"), 200).map((other) => {
        const id = ids.get(other);
        if (!id)
          throw new Wrong(
            `${say("waitsFor")} names ${other}, and there is no such task, or it is replaced.`,
          );
        return id;
      }),
    };
  });
  const titles = new Map(result.map((task) => [task.id, task.title]));
  const waitsFor = new Map(result.map((task) => [task.id, task.waitsFor]));
  for (const { id } of result) {
    // Tasks that are there already never wait for new ones, so a circle has only new ones.
    const circle = findCircle(waitsFor, id);
    if (circle)
      throw new Wrong(explainCircle(circle.map((x) => titles.get(x)!)));
  }
  return { tasks: result, replaces };
}

export function objectOf(
  value: unknown,
  name: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Wrong(`${name} has to be a JSON object.`);
  return value as Record<string, unknown>;
}
export function textOf(
  value: unknown,
  name: string,
  max: number,
  min = 1,
): string {
  const text = typeof value === "string" ? value.trim() : null;
  if (text === null || text.length < min || text.length > max)
    throw new Wrong(`${name} has to be a text of ${min} to ${max} characters.`);
  return text;
}
/** A list that may be left out. */
function textsOf(value: unknown, name: string, max: number): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max)
    throw new Wrong(`${name} has to be a list of at most ${max} texts.`);
  return value.map((entry) => textOf(entry, `Every entry of ${name}`, 500));
}
