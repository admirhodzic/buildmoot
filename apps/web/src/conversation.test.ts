import assert from "node:assert/strict";
import { test } from "node:test";
import type { EventPayloads, SessionEvent } from "@buildmoot/shared";
import { toConversation, type Run } from "./conversation.ts";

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
  assert.equal(during.active, during.items[0]);
  assert.equal(during.cost, 500);
  const run = during.active!;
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
  assert.equal(after.active?.runId, "2");
  assert.equal(after.latest?.runId, "2");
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
  const runs = () => toConversation(events).items as Run[];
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
  assert.equal(toConversation(events).pullRequest, undefined);
  const opened = { runId: "2", url: "https://x", number: 3, isNew: true };
  events.push(event("pull_request.opened", opened));
  assert.equal(toConversation(events).pullRequest?.number, 3);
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
  assert.equal(active, undefined);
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
