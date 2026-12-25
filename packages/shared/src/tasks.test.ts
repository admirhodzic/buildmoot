import assert from "node:assert/strict";
import { test } from "node:test";
import { findCircle, taskFrom } from "./tasks.ts";

test("a request becomes a task with a short title, and nothing of it is lost", () => {
  const of = (text: string) => taskFrom(text, "Claude");
  assert.deepEqual(of("@Claude, fix the  login"), {
    title: "fix the login",
    description: "",
  });
  assert.deepEqual(of("Ask @Claude"), {
    title: "Ask @Claude",
    description: "",
  });
  const lines = "Fix this:\n- one\n- two";
  assert.deepEqual(of(lines), {
    title: "Fix this: - one - two",
    description: lines,
  });
  const long = "😀".repeat(130);
  assert.equal([...of(long).title].length, 120);
  assert.equal(of(long).description, long);
  assert.equal(of("@Claude").title, "Task");
});

test("tasks that wait for each other are found, however long the circle is", () => {
  const find = (tasks: Record<string, string[]>, id: string) =>
    findCircle(new Map(Object.entries(tasks)), id);
  assert.equal(find({ a: ["b", "c"], b: ["d"], c: ["d"], d: [] }, "a"), null);
  assert.deepEqual(find({ a: ["a"] }, "a"), ["a", "a"]);
  assert.deepEqual(find({ a: ["b"], b: ["c"], c: ["a"] }, "a"), [
    ...["a", "b", "c", "a"],
  ]);
});
