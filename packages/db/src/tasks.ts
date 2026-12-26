import {
  explainCircle,
  findCircle,
  type Actor,
  type Plan,
  type Planning,
  type SeenTask,
  type TaskFields,
} from "@buildmoot/shared";
import {
  clean,
  NAME,
  runCommand,
  type CommandContext,
  type Request,
} from "./events.ts";
import type { Pool, Transaction } from "./index.ts";
import { ProjectNotFound } from "./projects.ts";
import { addRun, AgentUnavailable, KeyMissing, type RunJob } from "./runs.ts";

/** There is no such task in this session. */
export class TaskNotFound extends Error {}
/** Why this cannot be done to a task, in words for people. */
export class TaskProblem extends Error {}

interface Task extends TaskFields {
  id: string;
  version: number;
  changedBy: string | null;
  /** How its newest run stands. Null when it never had one. */
  status: string | null;
  /** The version that a person allowed to start. */
  approvedVersion: number | null;
  /** The newest run, if the task still says what it said then. */
  lastTry: string | null;
  /** Whether that run's work is part of the session's code, or changed nothing. */
  isCombined: boolean | null;
  /** Who wants it to start as soon as it can. */
  startRequestedBy: string | null;
  startProjectId: string | null;
  startWithoutRepository: boolean;
}
/** Tasks that wait for this one can start. */
const isFinished = (task: Task) => task.status === "done" && task.isCombined;
const isActive = ({ status }: Task) =>
  status === "queued" || status === "running";

/** The tasks of a session in their order. Nobody else can change them while the session is locked. */
async function readTasks(
  client: Pool | Transaction,
  sessionId: string,
): Promise<Task[]> {
  const { rows } = await client.query<Task>(
    `SELECT task.id, version, title, description, checks, responsible_id AS responsible, agent_id AS "agentId",
       waits_for AS "waitsFor", files, changed_by AS "changedBy", approved_version AS "approvedVersion",
       start_requested_by AS "startRequestedBy", start_project_id AS "startProjectId",
       start_without_repository AS "startWithoutRepository",
       newest.status, newest.combined AS "isCombined", CASE WHEN NOT EXISTS (
         SELECT FROM event e WHERE e.session_id = task.session_id AND e.seq > newest.request_seq
           AND e.type = 'task.changed' AND e.payload->>'taskId' = task.id::text) THEN newest.id END AS "lastTry"
     FROM task LEFT JOIN LATERAL (
       SELECT id, request_seq, status, combined FROM run WHERE task_id = task.id ORDER BY request_seq DESC LIMIT 1) newest ON true
     WHERE session_id = $1 ORDER BY position`,
    [sessionId],
  );
  return rows;
}

const tidyLines = (lines: string[]) =>
  lines.map((line) => clean(line).trim()).filter(Boolean);
const tidy = (fields: TaskFields): TaskFields => ({
  title: clean(fields.title).trim(),
  description: clean(fields.description).trim(),
  checks: tidyLines(fields.checks),
  responsible: fields.responsible,
  agentId: fields.agentId,
  waitsFor: [...new Set(fields.waitsFor)],
  files: tidyLines(fields.files),
});

/** `task` is the one that changes, or undefined for a new one. */
async function check(
  client: Transaction,
  sessionId: string,
  fields: TaskFields,
  tasks: Task[],
  task?: Task,
): Promise<void> {
  const { responsible, agentId, waitsFor } = fields;
  const { rows } = await client.query<{ person: boolean; agent: boolean }>(
    `SELECT EXISTS (SELECT FROM member m WHERE m.workspace_id = s.workspace_id AND person_id = $2) AS person,
       EXISTS (SELECT FROM agent a WHERE a.workspace_id = s.workspace_id AND a.id = $3 AND a.removed_at IS NULL) AS agent
     FROM session s WHERE s.id = $1`,
    [sessionId, responsible, agentId],
  );
  // Someone who has left stays responsible until people choose another one.
  if (responsible && responsible !== task?.responsible && !rows[0]!.person)
    throw new TaskProblem("This person is not in the workspace any more.");
  // The same goes for an agent that was removed.
  if (agentId && agentId !== task?.agentId && !rows[0]!.agent)
    throw new TaskProblem("This agent is not in the workspace.");
  const titles = new Map(tasks.map((t) => [t.id, t.title]));
  if (waitsFor.some((id) => !titles.has(id)))
    throw new TaskProblem(
      "A task that this one waits for was removed. Look at the list and save again.",
    );
  if (!task) return; // nothing can wait for a new task yet
  const all = new Map(tasks.map((t) => [t.id, t.waitsFor]));
  const circle = findCircle(all.set(task.id, waitsFor), task.id);
  if (circle)
    throw new TaskProblem(
      explainCircle(
        circle.map((id) => (id === task.id ? fields.title : titles.get(id)!)),
      ),
    );
}

/** Adds a task at the end. The caller has checked its fields. Without `isApproved` it is only a proposal. */
export async function addTask(
  { client, append }: CommandContext,
  sessionId: string,
  actor: Actor,
  { id, ...fields }: TaskFields & { id?: string },
  {
    isApproved = false,
    causedBy,
  }: { isApproved?: boolean; causedBy?: number } = {},
): Promise<{ taskId: string; seq: number }> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO task (session_id, position, title, description, checks, responsible_id, agent_id, waits_for, files, changed_by, id, approved_version)
     SELECT $1, coalesce(max(position), 0) + 1, $2, $3, $4::text[], $5::uuid, $6::uuid, $7::uuid[], $8::text[], $9::uuid,
       coalesce($10::uuid, gen_random_uuid()), $11::integer
     FROM task WHERE session_id = $1 RETURNING id`,
    [
      ...[sessionId, ...columns(fields), personOf(actor)],
      ...[id ?? null, isApproved ? 1 : null],
    ],
  );
  const taskId = rows[0]!.id;
  const seq = await append(
    "task.created",
    { taskId, ...fields },
    causedBy,
    actor,
  );
  return { taskId, seq };
}
const columns = (f: TaskFields) => [
  ...[f.title, f.description, f.checks, f.responsible],
  ...[f.agentId, f.waitsFor, f.files],
];
const personOf = (actor: Actor) => (actor.type === "person" ? actor.id : null);

export function createTask(
  pool: Pool,
  request: Request,
  input: TaskFields,
): Promise<{ taskId: string }> {
  const command = { ...request, name: "createTask", input };
  return runCommand(pool, command, async (context) => {
    const { client } = context;
    const { sessionId, actor } = request;
    const fields = tidy(input);
    await check(client, sessionId, fields, await readTasks(client, sessionId));
    const { taskId } = await addTask(context, sessionId, actor, fields);
    return { taskId };
  });
}

/** Finds a task that someone wants to change. `version` is the one that they saw. */
async function find(
  client: Transaction,
  { sessionId, actor }: Request,
  taskId: string,
  version?: number,
): Promise<{ task: Task; tasks: Task[] }> {
  const tasks = await readTasks(client, sessionId);
  const task = tasks.find((t) => t.id === taskId);
  if (!task) throw new TaskNotFound();
  if (version === undefined || version === task.version) return { task, tasks };
  const { rows } = await client.query<{ login: string }>(
    "SELECT login FROM person WHERE id = $1 AND id <> $2",
    [task.changedBy, personOf(actor)],
  );
  throw new TaskProblem(
    rows[0]
      ? `${rows[0].login} changed this task in the meantime. Look at the change, then try again.`
      : "This task was changed in the meantime. Look at the change, then try again.",
  );
}

/** Replaces what a task says, unless someone changed it after version number `version`. */
export function changeTask(
  pool: Pool,
  request: Request,
  taskId: string,
  version: number,
  input: TaskFields,
): Promise<{ version: number }> {
  const command = {
    ...request,
    name: "changeTask",
    input: { taskId, version, ...input },
  };
  return runCommand(pool, command, async ({ client, append }) => {
    const { task, tasks } = await find(client, request, taskId, version);
    const fields = tidy(input);
    const before = JSON.stringify(columns(task));
    if (JSON.stringify(columns(fields)) === before) return { version };
    await check(client, request.sessionId, fields, tasks, task);
    await client.query(
      `UPDATE task SET title = $2, description = $3, checks = $4, responsible_id = $5, agent_id = $6,
         waits_for = $7, files = $8, changed_by = $9, version = version + 1 WHERE id = $1`,
      [...[taskId, ...columns(fields)], personOf(request.actor)],
    );
    const next = { taskId, version: version + 1, ...fields };
    await append("task.changed", next);
    return { version: version + 1 };
  });
}

/**
 * Puts a task in front of task `before`, or at the end. `next` is the one that followed it when the
 * person decided this, so that two people who sort at the same time do not undo each other's work.
 */
export function moveTask(
  pool: Pool,
  request: Request,
  taskId: string,
  before: string | null,
  next: string | null,
): Promise<object> {
  const input = { taskId, before, next };
  const command = { ...request, name: "moveTask", input };
  return runCommand(pool, command, async ({ client, append }) => {
    const { tasks } = await find(client, request, taskId);
    const order = tasks.map((t) => t.id);
    const at = order.indexOf(taskId);
    if ((order[at + 1] ?? null) !== next)
      throw new TaskProblem(
        "Someone else changed the order in the meantime. Look at it, then try again.",
      );
    order.splice(at, 1);
    const to = before === null ? order.length : order.indexOf(before);
    if (to < 0) throw new TaskNotFound();
    if (to === at) return {};
    order.splice(to, 0, taskId);
    await client.query(
      `UPDATE task SET position = o.position FROM unnest($1::uuid[]) WITH ORDINALITY AS o (id, position)
       WHERE task.id = o.id`,
      [order],
    );
    await append("task.moved", { taskId, before });
    return {};
  });
}

/** Removes a task that no agent has worked on. */
export function removeTask(
  pool: Pool,
  request: Request,
  taskId: string,
  version: number,
): Promise<object> {
  const input = { taskId, version };
  const command = { ...request, name: "removeTask", input };
  return runCommand(pool, command, async ({ client, append }) => {
    const { task, tasks } = await find(client, request, taskId, version);
    if (task.status)
      throw new TaskProblem(
        "An agent has worked on this task, so it stays in the list.",
      );
    const waiting = tasks.find((t) => t.waitsFor.includes(taskId));
    if (waiting)
      throw new TaskProblem(
        `“${waiting.title}” waits for this task. Change that first.`,
      );
    await client.query("DELETE FROM task WHERE id = $1", [taskId]);
    await append("task.removed", { taskId });
    return {};
  });
}

interface Started {
  /** Null when it starts later, because it waits for other tasks. */
  runId: string | null;
}

/**
 * Gives a task to its agent, or notes that it should start as soon as the tasks that it waits for are
 * done. `version` is the one that the person saw.
 */
export function startTask(
  pool: Pool,
  request: Request,
  taskId: string,
  version: number,
  projectId: string | null,
): Promise<Started> {
  const input = { taskId, version, projectId };
  const command = { ...request, name: "startTask", input };
  return runCommand(pool, command, async (context) => {
    const found = await find(context.client, request, taskId, version);
    return begin(context, request, found, projectId);
  });
}

/** Starts several tasks as startTask does, in the order of the list. If one cannot start, none does. */
export function startTasks(
  pool: Pool,
  request: Request,
  seen: SeenTask[],
  projectId: string | null,
): Promise<{ tasks: Started[] }> {
  const input = { tasks: seen, projectId };
  const command = { ...request, name: "startTasks", input };
  return runCommand(pool, command, async (context) => {
    const found = [];
    for (const { taskId, version } of seen)
      found.push(await find(context.client, request, taskId, version));
    found.sort((a, b) => a.tasks.indexOf(a.task) - b.tasks.indexOf(b.task));
    const tasks = [];
    for (const one of found)
      tasks.push(await begin(context, request, one, projectId));
    return { tasks };
  });
}

async function begin(
  context: CommandContext,
  request: Request,
  { task, tasks }: { task: Task; tasks: Task[] },
  projectId: string | null,
): Promise<Started> {
  const { client, append } = context;
  if (isFinished(task)) throw new TaskProblem("This task is already done.");
  if (task.status === "done" && task.lastTry)
    throw new TaskProblem(
      "An agent has finished this. Approve its work or send it back.",
    );
  if (task.approvedVersion !== task.version)
    throw new TaskProblem(
      "Nobody has approved this task as it is now. Approve the plan first.",
    );
  if (!task.agentId)
    throw new TaskProblem("Choose an agent for this task first.");
  if (isReady(task, tasks)) {
    await forgetStart(client, task.id);
    return addRun(
      context,
      request,
      newRun(task, projectId, projectId === null),
    );
  }
  if (task.startRequestedBy) return { runId: null }; // someone else was faster
  const { rowCount } = await client.query(
    `UPDATE task SET start_requested_by = $2, start_project_id = p.id, start_without_repository = $3::uuid IS NULL
     FROM session s LEFT JOIN project p ON p.workspace_id = s.workspace_id AND p.id = $3
     WHERE task.id = $1 AND s.id = task.session_id AND ($3::uuid IS NULL OR p.id IS NOT NULL)`,
    [task.id, personOf(request.actor), projectId],
  );
  if (!rowCount) throw new ProjectNotFound();
  await append("task.start_requested", { taskId: task.id });
  return { runId: null };
}
const isReady = (task: Task, tasks: Task[]) =>
  tasks.every((t) => !task.waitsFor.includes(t.id) || isFinished(t));
// As a retry, it also gets what people told the agent before.
const newRun = (
  task: Task,
  projectId: string | null,
  withoutRepository: boolean,
) => ({
  ...{
    projectId,
    withoutRepository,
    agentId: task.agentId,
    retryOf: task.lastTry,
  },
  ...{ taskId: task.id, task: textOf(task) },
});
const forgetStart = (client: Transaction, taskId: string) =>
  client.query(
    "UPDATE task SET start_requested_by = NULL, start_project_id = NULL, start_without_repository = false WHERE id = $1",
    [taskId],
  );

/** A task does not start by itself any more. */
export function cancelStart(
  pool: Pool,
  request: Request,
  taskId: string,
): Promise<object> {
  const command = { ...request, name: "cancelStart", input: { taskId } };
  return runCommand(pool, command, async ({ client, append }) => {
    const { task } = await find(client, request, taskId);
    if (!task.startRequestedBy) return {}; // it has started, or someone else was faster
    await forgetStart(client, taskId);
    await append("task.start_cancelled", { taskId, problem: null });
    return {};
  });
}

/** No task of a session starts by itself any more. */
export async function cancelStarts(
  { client, append }: CommandContext,
  sessionId: string,
): Promise<void> {
  const { rows } = await client.query<{ id: string }>(
    "SELECT id FROM task WHERE session_id = $1 AND start_requested_by IS NOT NULL ORDER BY id",
    [sessionId],
  );
  for (const { id: taskId } of rows) {
    await forgetStart(client, taskId);
    await append("task.start_cancelled", { taskId, problem: null });
  }
}

/**
 * Starts the tasks that people want to start and that have nothing left to wait for. They count as
 * started by the person who wanted it. `causedBy` is the event that may have made them ready.
 */
export async function startWaiting(
  context: CommandContext,
  sessionId: string,
  causedBy: number,
): Promise<void> {
  const { client, append } = context;
  const tasks = await readTasks(client, sessionId);
  for (const task of tasks) {
    const { id: taskId, startRequestedBy: id, startProjectId } = task;
    const isFree = task.startWithoutRepository;
    if (!id || !task.agentId || task.approvedVersion !== task.version) continue;
    if (!isReady(task, tasks)) continue;
    await forgetStart(client, taskId);
    const actor = { type: "person", id } as const;
    let problem: string | null = null;
    const { rowCount } = await client.query(
      `SELECT FROM session s JOIN member m USING (workspace_id) WHERE s.id = $1 AND m.person_id = $2`,
      [sessionId, id],
    );
    if (!rowCount)
      problem = "Whoever wanted to start it is not in the workspace any more.";
    else
      try {
        const run = { ...newRun(task, startProjectId, isFree), causedBy };
        await addRun(context, { sessionId, actor }, run);
      } catch (error) {
        // All of these are found out before anything is written.
        if (error instanceof AgentUnavailable) problem = error.message;
        else if (error instanceof KeyMissing)
          problem = "The workspace has no key for this agent any more.";
        else if (error instanceof ProjectNotFound)
          problem = "The repository is not connected any more.";
        else throw error;
      }
    if (problem)
      await append("task.start_cancelled", { taskId, problem }, causedBy);
  }
}

/** What the agent reads. */
function textOf({ title, description, checks, files }: Task): string {
  return [
    title,
    description,
    checks.length &&
      `Done when:\n${checks.map((check) => `- ${check}`).join("\n")}`,
    files.length &&
      `Files that this is expected to touch:\n${files.map((file) => `- ${file}`).join("\n")}\nChange others only if the task needs it.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Whether a person still has to approve this task before it can start. */
const isOpen = (task: Task) =>
  task.approvedVersion !== task.version && !isActive(task) && !isFinished(task);

/**
 * Allows the session's tasks to start. `seen` is every task that still needs this, in the version that
 * the person saw. If anything else needs it by now, nothing is approved.
 */
export function approvePlan(
  pool: Pool,
  request: Request,
  seen: SeenTask[],
): Promise<object> {
  const input = { tasks: seen };
  const command = { ...request, name: "approvePlan", input };
  return runCommand(pool, command, async (context) => {
    const { client, append } = context;
    const all = await readTasks(client, request.sessionId);
    const tasks = all
      .filter(isOpen)
      .map(({ id, version }) => ({ taskId: id, version }));
    if (!tasks.length) return {}; // someone else was faster
    const keys = (list: SeenTask[]) =>
      list
        .map((t) => `${t.taskId}:${t.version}`)
        .toSorted()
        .join();
    if (keys(tasks) !== keys(seen))
      throw new TaskProblem(
        "The plan changed in the meantime, so nothing was approved. Look at it, then approve it again.",
      );
    await client.query(
      "UPDATE task SET approved_version = version WHERE id = ANY ($1)",
      [tasks.map((t) => t.taskId)],
    );
    const seq = await append("plan.approved", { tasks });
    await startWaiting(context, request.sessionId, seq);
    return {};
  });
}

const isDraft = (task: Task) =>
  !task.changedBy && !task.approvedVersion && !task.status;

/** For runners. What the agent that drafts a plan has to know. */
export async function readPlanning(
  pool: Pool,
  { sessionId, requestSeq }: RunJob,
): Promise<Planning> {
  const { rows } = await pool.query<Omit<Planning, "tasks">>(
    `SELECT ${NAME} AS goal, e.actor_id AS responsible,
       (SELECT coalesce(json_agg(json_build_object('id', a.id, 'name', a.name) ORDER BY a.created_at, a.id), '[]')
        FROM agent a JOIN provider_key k USING (workspace_id, provider) WHERE a.workspace_id = s.workspace_id
          AND a.removed_at IS NULL AND NOT a.paused AND NOT a.read_only) AS agents
     FROM session s JOIN event e ON e.session_id = s.id AND e.seq = $2 WHERE s.id = $1`,
    [sessionId, requestSeq],
  );
  const tasks = (await readTasks(pool, sessionId)).map((task) => ({
    ...{ id: task.id, title: task.title, description: task.description },
    ...{ checks: task.checks, files: task.files, waitsFor: task.waitsFor },
    ...{ responsible: task.responsible, agentId: task.agentId },
    ...{ isDraft: isDraft(task), isDone: isFinished(task) === true },
  }));
  return { ...rows[0]!, tasks };
}

/** Puts what an agent drafted into the list. People may have changed that while the agent worked. */
export async function addPlan(
  context: CommandContext,
  sessionId: string,
  actor: Actor,
  causedBy: number,
  plan: Plan,
): Promise<void> {
  const { client, append } = context;
  const tasks = await readTasks(client, sessionId);
  let replaced = tasks.filter(
    (t) => plan.replaces.includes(t.id) && isDraft(t),
  );
  // What a task that stays waits for has to stay too.
  for (let before = -1; before !== replaced.length;) {
    before = replaced.length;
    const staying = tasks.filter((t) => !replaced.includes(t));
    replaced = replaced.filter(
      (task) => !staying.some((t) => t.waitsFor.includes(task.id)),
    );
  }
  await client.query("DELETE FROM task WHERE id = ANY ($1)", [
    replaced.map((t) => t.id),
  ]);
  for (const { id } of replaced)
    await append("task.removed", { taskId: id }, causedBy);
  const known = new Set(
    [...tasks.filter((t) => !replaced.includes(t)), ...plan.tasks].map(
      (t) => t.id,
    ),
  );
  for (const { id, ...input } of plan.tasks) {
    const waitsFor = input.waitsFor.filter((other) => known.has(other));
    const task = { id, ...tidy({ ...input, waitsFor }) };
    await addTask(context, sessionId, actor, task, { causedBy });
  }
}
