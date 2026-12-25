import assert from "node:assert/strict";
import { test } from "node:test";
import type { Run } from "./conversation.ts";
import { nameOf, NEW_TASK, recipientOf } from "./recipient.ts";

const [a, b] = ["a", "b"].map((runId) => ({ runId }) as Run) as [Run, Run];

test("a message goes where it is clear, and otherwise a person has to choose", () => {
  assert.deepEqual(recipientOf([]), { kind: NEW_TASK });
  assert.deepEqual(recipientOf([a]), { kind: "run", run: a });
  assert.deepEqual(recipientOf([a, b]), { kind: "unclear" });
  assert.deepEqual(recipientOf([a, b], "b"), { kind: "run", run: b });
  assert.deepEqual(recipientOf([a, b], NEW_TASK), { kind: NEW_TASK });
});

test("a message never moves to another run by itself", () => {
  assert.deepEqual(recipientOf([b], "a"), { kind: "ended" });
  assert.deepEqual(recipientOf([], "a"), { kind: "ended" });
  assert.deepEqual(recipientOf([a], NEW_TASK), { kind: NEW_TASK });
});

test("a run is known by its task", () => {
  const tasks = [
    { id: "x", title: "First" },
    { id: "y", title: "Second" },
  ];
  assert.equal(nameOf({ taskId: "y", task: "…" }, tasks), "2. “Second”");
  assert.equal(nameOf({ task: "Do it\nnow" }, tasks), "“Do it”");
  assert.equal(nameOf({ task: "", plan: true }, tasks), "Drafting a plan");
  assert.equal(nameOf({ task: "x".repeat(61) }, []).length, 63);
});
