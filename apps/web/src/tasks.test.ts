import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  EventPayloads,
  SessionEvent,
  TaskFields,
} from "@buildmoot/shared";
import { toConversation } from "./conversation.ts";
import {
  catchUp,
  clashesOf,
  isFinished,
  edit,
  needsApproval,
  settle,
  stageOf,
  toFields,
  toTasks,
} from "./tasks.ts";

const event = <T extends keyof EventPayloads>(
  type: T,
  payload: EventPayloads[T],
  by = "ana",
) =>
  ({
    actor: by === "system" ? { type: by, id: "x" } : { type: "person", id: by },
    ...{ seq: 0, type, payload, causedBy: null, createdAt: "now" },
  }) as SessionEvent;
const fields = (title: string, more: Partial<TaskFields> = {}) => ({
  ...{ title, description: "", checks: [], files: [], waitsFor: [] },
  ...{ responsible: null, agentId: null, ...more },
});
const create = (taskId: string, runIds?: string[]) =>
  event("task.created", { taskId, ...fields(taskId), runIds });
const request = (runId: string, taskId?: string) =>
  event("run.requested", {
    ...{ runId, taskId, repository: "a/app", task: "x", retryOf: null },
  });
const finish = (runId: string, status: "done" | "failed") =>
  event("run.finished", { runId, status, problem: null });
const change = (taskId: string, version: number, next: TaskFields) =>
  event("task.changed", { taskId, version, ...next }, "ben");

test("events become tasks in the order that people gave them", () => {
  const { tasks, removed } = toTasks([
    ...[create("a"), create("b"), create("c"), create("d")],
    event("task.moved", { taskId: "c", before: "a" }),
    event("task.moved", { taskId: "a", before: null }),
    event("task.removed", { taskId: "b" }, "ben"),
    change("d", 2, fields("New")),
  ]);
  assert.deepEqual(
    tasks.map((t) => [t.id, t.title, t.version, t.by]),
    [
      ["c", "c", 1, "ana"],
      ["d", "New", 2, "ben"],
      ["a", "a", 1, "ana"],
    ],
  );
  assert.deepEqual([...removed], [["b", "ben"]]);
});

test("a task stands as its newest run does, also when it is older than tasks are", () => {
  const { tasks } = toTasks([
    ...[request("1"), finish("1", "failed"), request("2"), finish("2", "done")],
    ...[create("old", ["2", "1"]), create("new"), create("idle")],
    ...[request("3", "new"), finish("3", "done"), request("4", "new")],
  ]);
  assert.deepEqual(
    tasks.map((t) => t.status),
    ["done", "active", undefined],
  );
});

test("someone else's change arrives in an open form, and nobody's words are lost", () => {
  const at = (version: number, next: TaskFields) =>
    toTasks([create("a"), change("a", version, next)]).tasks[0]!;
  const open = edit(toTasks([create("a")]).tasks[0]!);
  const mine = {
    ...open,
    draft: { ...open.draft, title: "Mine", checks: "one\n" },
  };
  // Ben changed the title too, and the files, which Ana had not touched.
  const now = catchUp(mine, at(2, fields("Ben's", { files: ["b.ts"] })));
  assert.deepEqual([now.version, now.by], [2, "ben"]);
  assert.deepEqual([now.conflicts, now.taken], [["title"], ["files"]]);
  assert.deepEqual(toFields(now.draft), {
    ...fields("Mine", { checks: ["one"], files: ["b.ts"] }),
  });
  assert.equal(catchUp(now, at(2, fields("Ben's"))), now); // seen already

  // The choice about the title is still open after an unrelated change.
  const later = catchUp(
    now,
    at(3, fields("Ben's", { files: ["b.ts"], description: "Why" })),
  );
  assert.deepEqual(later.conflicts, ["title"]);
  assert.equal(later.draft.description, "Why");
  assert.equal(settle(later, "title", "mine").draft.title, "Mine");
  const theirs = settle(later, "title", "theirs");
  assert.deepEqual([theirs.draft.title, theirs.conflicts], ["Ben's", []]);

  // Both wrote the same, so there is nothing to choose.
  assert.deepEqual(catchUp(mine, at(2, fields("Mine"))).conflicts, []);
});

test("a task needs an approval of the version that it has now", () => {
  const approve = (taskId: string, version: number) =>
    event("plan.approved", { tasks: [{ taskId, version }] }, "ben");
  const open = (...events: SessionEvent[]) =>
    toTasks(events).tasks.filter(needsApproval).length;
  const edited = change("a", 2, fields("New"));
  assert.equal(open(create("a")), 1);
  assert.equal(open(create("a"), approve("a", 1)), 0);
  assert.equal(open(create("a"), approve("a", 1), edited), 1);
  assert.equal(open(create("a"), edited, approve("a", 2)), 0);
  // Asking an agent directly approves it, also before there were tasks.
  const failed = [request("1", "a"), finish("1", "failed")];
  assert.equal(open(create("a"), ...failed), 0);
  assert.equal(open(create("a", ["0"])), 0);
  assert.equal(open(create("a"), ...failed, edited), 1);
  // Nothing is left to approve while an agent works on it, or after that.
  assert.equal(open(create("a"), request("1", "a"), edited), 0);
});

test("a task that could run beside another warns about the files that both touch", () => {
  const make = (id: string, files: string[], waitsFor: string[] = []) =>
    event("task.created", { taskId: id, ...fields(id, { files, waitsFor }) });
  const { tasks } = toTasks([
    make("a", ["src/a.ts", "README.md"]),
    make("b", ["./src/", "docs/x.md"]),
    make("c", ["src/a.ts"], ["b"]),
    make("d", ["src/a.ts"], ["c"]),
    make("e", ["src/ab.ts", "docs/xy.md"]),
    make("f", ["README.md"]),
    ...[request("1", "f"), finish("1", "done")],
  ]);
  const clashes = (i: number) =>
    clashesOf(tasks[i]!, tasks).map((c) => [c.task.id, ...c.files]);
  assert.deepEqual(clashes(0), [
    ["b", "src/a.ts"],
    ["c", "src/a.ts"],
    ["d", "src/a.ts"],
  ]);
  // Not with what it waits for, also not through another one, nor with what is done.
  assert.deepEqual(clashes(3), [["a", "src/a.ts"]]);
  assert.deepEqual(clashes(4), [["b", "src/ab.ts"]]);
  assert.deepEqual(clashes(5), []);
});

test("a task shows whether it starts by itself and whether its work is in the code", () => {
  const ask = event("task.start_requested", { taskId: "a" }, "ben");
  const task = (...events: SessionEvent[]) =>
    toTasks([create("a"), ...events]).tasks[0]!;
  const cancel = (problem: string | null) =>
    event("task.start_cancelled", { taskId: "a", problem });
  assert.equal(task(ask).startBy, "ben");
  assert.equal(task(ask, cancel(null)).startBy, undefined);
  assert.equal(task(ask, cancel("Why")).startProblem, "Why");
  assert.equal(task(ask, cancel("Why"), ask).startProblem, undefined);
  assert.equal(task(ask, request("1", "a")).startBy, undefined);
  const end = (code: "latest" | "separate") =>
    event("run.finished", { runId: "1", status: "done", problem: null, code });
  assert.ok(isFinished(task(request("1", "a"), end("latest"))));
  assert.ok(!isFinished(task(request("1", "a"), end("separate"))));
  const again = [request("1", "a"), end("separate"), request("2", "a")];
  assert.equal(task(...again).status, "active");
  assert.ok(!task(...again).isTaken);
  const taken = event("run.preparing", { runId: "2" });
  assert.ok(task(...again, taken).isTaken);
});

test("a task's stage says what has to happen next", () => {
  const events: SessionEvent[] = [create("a")];
  const stage = (...more: SessionEvent[]) => {
    events.push(...more);
    const runs = toConversation(events).items.filter((i) => i.kind === "run");
    return stageOf(toTasks(events).tasks[0]!, runs.at(-1));
  };
  const done = event("run.finished", {
    ...{ runId: "1", status: "done", problem: null, code: "separate" },
  });
  const step = (type: "work.approved" | "merge.started" | "run.preparing") =>
    event(type, { runId: "1" });
  assert.equal(stage(), "draft");
  const seen = { tasks: [{ taskId: "a", version: 1 }] };
  assert.equal(stage(event("plan.approved", seen)), "todo");
  const wanted = event("task.start_requested", { taskId: "a" });
  assert.equal(stage(wanted), "scheduled");
  assert.equal(stage(request("1", "a")), "queued");
  assert.equal(stage(step("run.preparing")), "working");
  assert.equal(stage(done), "review");
  assert.equal(stage(step("work.approved")), "approved");
  assert.equal(stage(step("merge.started")), "merging");
  const joined = event("merge.finished", {
    ...{ runId: "1", result: "joined", checked: true },
    ...{ changes: null, commit: null },
  });
  assert.equal(stage(joined), "done");
  assert.ok(isFinished(toTasks(events).tasks[0]!));
});
