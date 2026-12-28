import assert from "node:assert/strict";
import { test } from "node:test";
import type { EventPayloads, SessionEvent } from "@buildmoot/shared";
import { published, toConversation, workOf, type Run } from "./conversation.ts";

const runsOf = (events: SessionEvent[]) =>
  toConversation(events).items.filter((i) => i.kind === "run");

let seq = 0;
const event = <T extends keyof EventPayloads>(
  type: T,
  payload: EventPayloads[T],
) =>
  ({
    seq: ++seq,
    actor: { type: "person", id: "ana" },
    type,
    payload,
    causedBy: null,
    createdAt: "2026-12-24T12:00:00.000Z",
  }) as SessionEvent;
const request = (runId: string) =>
  event("run.requested", {
    runId,
    repository: "a/app",
    task: "Do it",
    retryOf: null,
  });
const tool = (toolId: string, status: "running" | "done") =>
  event("run.tool", { runId: "1", toolId, title: "ls", status, output: "" });

test("events become messages and runs, in the order they began", () => {
  const events = [
    event("session.created", { goal: "Goal" }),
    request("1"),
    event("message.posted", { text: "hello" }),
    event("run.started", { runId: "1", commit: "abc" }),
    event("run.text", { runId: "1", text: "I will " }),
    event("run.text", { runId: "1", text: "look." }),
    tool("a", "running"),
    tool("b", "running"),
    tool("a", "done"),
    event("run.usage", { runId: "1", cost: 500 }),
    event("run.text", { runId: "1", text: "All " }),
    event("run.text", { runId: "1", text: "done." }),
  ];
  const during = toConversation(events);
  assert.deepEqual(
    during.items.map((i) => i.kind),
    ["run", "message"],
  );
  assert.deepEqual(during.active, [during.items[0]]);
  assert.equal(during.cost, 500);
  const run = during.active[0]!;
  assert.equal(run.commit, "abc");
  assert.equal(run.answer, undefined); // it may go on
  assert.deepEqual(
    run.steps.map((s) => (typeof s === "string" ? s : s.toolId + s.status)),
    ["I will look.", "adone", "brunning", "All done."],
  );

  const result = { status: "done", problem: null, cost: 700 } as const;
  events.push(event("run.finished", { runId: "1", ...result }), request("2"));
  events.push(event("run.usage", { runId: "2", cost: 50 }));
  const after = toConversation(events);
  const first = after.items[0] as Run;
  assert.equal(first.answer, "All done.");
  assert.equal(first.steps.length, 3);
  assert.equal(after.cost, 750);
  assert.equal(after.active[0]?.runId, "2");
});

test("the newest changes are known, also when the last ones were not saved", () => {
  const changes = (files: number) => ({ files, added: 1, removed: 0 });
  const events = [
    request("1"),
    event("run.changed", { runId: "1", changes: changes(1) }),
    event("run.changed", { runId: "1", changes: changes(2) }),
  ];
  const now = () => toConversation(events).items[0] as Run;
  assert.deepEqual(now().changes, changes(2));
  const end = { runId: "1", status: "failed", problem: "x" } as const;
  events.push(event("run.finished", { ...end, changes: null }));
  assert.deepEqual(now().changes, changes(2));
  events.push(event("run.finished", { ...end, changes: changes(3) }));
  assert.deepEqual(now().changes, changes(3));
});

test("only the newest finished changes can be approved, and what became of them is known", () => {
  const changes = { files: 1, added: 1, removed: 0 };
  const done = (runId: string, files = 1) =>
    event("run.finished", {
      ...({ runId, status: "done", problem: null } as const),
      changes: { ...changes, files },
    });
  const events = [request("1"), done("1"), request("2")];
  const runs = () => runsOf(events);
  assert.deepEqual(
    runs().map((r) => r.canPublish),
    [true, false],
  );
  events.push(done("2"));
  assert.deepEqual(
    runs().map((r) => r.canPublish),
    [false, true],
  );

  events.push(event("pull_request.requested", { runId: "2", title: "T" }));
  assert.equal(runs()[1]!.publication?.title, "T");
  events.push(event("pull_request.failed", { runId: "2", problem: "x" }));
  assert.equal(runs()[1]!.publication?.problem, "x");
  events.push(event("pull_request.requested", { runId: "2", title: "T" }));
  assert.equal(runs()[1]!.publication?.problem, undefined);
  const onGitHub = () =>
    published([...toConversation(events).code.values()][0]!);
  assert.deepEqual(onGitHub(), { count: 0, pullRequest: undefined });
  const opened = { runId: "2", url: "https://x", number: 3, isNew: true };
  events.push(event("pull_request.opened", opened));
  assert.equal(onGitHub().count, 2); // the first one is part of it
  assert.equal(onGitHub().pullRequest?.number, 3);
  events.push(request("3"), done("3", 0));
  assert.deepEqual(
    runs().map((r) => r.canPublish),
    [false, false, false],
  );
});

test("a run that ends before it says anything has no answer", () => {
  const { items, active } = toConversation([
    request("1"),
    event("run.stop_requested", { runId: "1" }),
    event("run.finished", { runId: "1", status: "stopped", problem: null }),
  ]);
  const run = items[0] as Run;
  assert.deepEqual(active, []);
  assert.equal(run.answer, undefined);
  assert.equal(run.end?.status, "stopped");
});

test("each message says whom it is for and whether Claude got it", () => {
  const { items } = toConversation([
    request("1"),
    event("message.posted", { text: "Lunch?" }),
    event("message.posted", { text: "Use blue", runId: "1", urgent: true }),
    event("message.posted", { text: "And red", runId: "1", urgent: false }),
    event("run.message_delivered", { runId: "1", message: seq - 1 }),
    event("run.stop_requested", { runId: "1" }),
  ]);
  const messages = items.filter((i) => i.kind === "message");
  assert.deepEqual(
    messages.map((m) => [m.text, m.run?.runId, m.urgent, m.isDelivered]),
    [
      ["Lunch?", undefined, false, false],
      ["Use blue", "1", true, true],
      ["And red", "1", false, false],
    ],
  );
  assert.equal((items[0] as Run).stoppedBy, "ana");
});

test("a run names its agent, and older runs were Claude's", () => {
  const asked = request("2");
  Object.assign(asked.payload, { agent: { id: "a", name: "Codex" } });
  const { items } = toConversation([request("1"), asked]);
  assert.deepEqual(
    items.map((i) => i.kind === "run" && i.agent),
    ["Claude", "Codex"],
  );
});

test("several runs work at once, and each keeps its own state", () => {
  const ask = (runId: string, taskId: string, retryOf: string | null = null) =>
    event("run.requested", {
      ...{ runId, taskId, repository: "a/app", task: "x", retryOf },
    });
  const end = (
    runId: string,
    status: "done" | "failed",
    code?: "latest" | "separate",
  ) =>
    event("run.finished", {
      ...{ runId, status, problem: null, code },
      changes: { files: 1, added: 1, removed: 0 },
    });
  const events = [
    ...[ask("1", "a"), ask("2", "b"), ask("3", "c"), ask("4", "d")],
    ...["1", "2", "3"].map((runId) => event("run.preparing", { runId })),
    event("run.text", { runId: "2", text: "two" }),
    event("run.text", { runId: "1", text: "one" }),
    event("run.text", { runId: "2", text: "!" }),
  ];
  const runs = () => toConversation(events).items as Run[];
  assert.deepEqual(
    runs().map((r) => [r.isTaken, r.steps]),
    [
      [true, ["one"]],
      [true, ["two!"]],
      [true, []],
      [false, []],
    ],
  );
  events.push(end("2", "done", "latest"), end("1", "done", "separate"));
  events.push(end("3", "failed"));
  assert.deepEqual(
    toConversation(events).active.map((r) => r.runId),
    ["4"],
  );
  assert.deepEqual(
    runs().map((r) => [r.canPublish, r.canRetry]),
    [
      [false, false],
      [true, false],
      [false, true],
      [false, false],
    ],
  );
  events.push(ask("5", "c", "3"));
  assert.ok(!runs()[2]!.canRetry);
});

const askFor = (runId: string, more: Partial<EventPayloads["run.requested"]>) =>
  event("run.requested", {
    ...{ runId, repository: "a/app", task: "x", retryOf: null, ...more },
  });
const finish = (
  runId: string,
  more: Partial<EventPayloads["run.finished"]> = {},
) =>
  event("run.finished", {
    ...{ runId, status: "done", problem: null, code: "separate" },
    ...{ changes: { files: 1, added: 1, removed: 0 }, ...more },
  });
const joined = (runId: string, files: number) =>
  event("merge.finished", {
    ...{ runId, result: "joined", checked: true, commit: "abc" },
    changes: { files, added: files, removed: 0 },
  });

test("work waits for approval, joins one after another, and only the newest code can be published", () => {
  const events = [
    ...[askFor("1", { taskId: "a" }), askFor("2", { taskId: "b" })],
    ...[finish("1"), finish("2", { asks: true })],
  ];
  const states = () => runsOf(events).map(workOf);
  assert.deepEqual(states(), ["review", "asks"]);
  const step = (type: "work.approved" | "merge.started", runId: string) =>
    events.push(event(type, { runId }));
  step("work.approved", "1");
  step("work.approved", "2");
  step("merge.started", "1");
  assert.deepEqual(states(), ["merging", "approved"]);
  events.push(joined("1", 1));
  assert.deepEqual(states(), ["merged", "approved"]);
  events.push(event("work.approval_withdrawn", { runId: "2" }));
  assert.deepEqual(states(), ["merged", "asks"]);
  step("work.approved", "2");
  events.push(joined("2", 2));
  const { code, items } = toConversation(events);
  assert.deepEqual(
    code
      .get("a/app")!
      .map((s) => [s.run.runId, s.by, s.changes?.files, s.run.canPublish]),
    [
      ["1", "ana", 1, false],
      ["2", "ana", 2, true],
    ],
  );
  assert.deepEqual(
    items.flatMap((i) => (i.kind === "note" ? [i.what] : [])),
    ["approved", "approved", "joined", "withdrawn", "approved", "joined"],
  );
});

test("work that does not fit goes back, and its new version waits for approval again", () => {
  const events = [
    ...[askFor("1", { taskId: "a" }), finish("1")],
    event("work.approved", { runId: "1" }),
    event("merge.finished", {
      ...{ runId: "1", result: "conflict", files: ["x.ts"] },
    }),
  ];
  const last = () => runsOf(events).at(-1)!;
  assert.equal(workOf(last()), "conflict"); // for example because the key is gone
  events.push(
    askFor("2", { taskId: "a", revises: "1", because: "conflict" }),
    event("run.started", { runId: "2", commit: "abc", conflicts: ["x.ts"] }),
  );
  assert.deepEqual(runsOf(events).map(workOf), ["replaced", undefined]);
  assert.deepEqual(last().conflicts, ["x.ts"]);
  events.push(finish("2"));
  assert.equal(workOf(last()), "review");
  assert.equal(toConversation(events).code.size, 0);
});

test("what people decided about the findings of a review is known", () => {
  const finding = (id: string) => ({ id, file: "a.ts", line: 1, text: id });
  const list = ["x", "y", "z"].map(finding);
  const events = [
    ...[askFor("1", { taskId: "a" }), finish("1")],
    askFor("2", { reviews: "1" }),
    finish("2", { findings: list, changes: null, code: undefined }),
    event("finding.dismissed", { runId: "2", findingId: "x" }),
    askFor("3", { taskId: "a", revises: "1", findings: ["y"] }),
  ];
  const [work, review] = runsOf(events);
  assert.deepEqual(work!.reviewedBy, [review]);
  assert.deepEqual(
    review!.findings.map((f) => f.state),
    ["dismissed", "sent", "open"],
  );
  assert.equal(workOf(review!), undefined);
  assert.equal(toConversation(events).code.size, 0);
  assert.deepEqual([work!.isNewest, review!.isNewest], [false, true]);
});

test("a run has the owner that it was given to, and can be locked", () => {
  const events = [request("1"), event("run.locked", { runId: "1" })];
  const locked = toConversation(events).active[0]!;
  assert.deepEqual([locked.owner, locked.isLocked], ["ana", true]);
  events.push(
    event("run.handed_over", { runId: "1", to: "ben" }),
    event("run.unlocked", { runId: "1" }),
  );
  const { active, items } = toConversation(events);
  assert.deepEqual([active[0]!.owner, active[0]!.isLocked], ["ben", false]);
  assert.deepEqual(
    items.flatMap((i) => (i.kind === "note" ? [i.what] : [])),
    ["locked", "handed over", "unlocked"],
  );
});
