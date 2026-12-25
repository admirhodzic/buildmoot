import assert from "node:assert/strict";
import { test } from "node:test";
import { readPlan, type Planning } from "./plan.ts";

const nothing = { description: "", checks: [], files: [], waitsFor: [] };
const old = { ...nothing, responsible: null, agentId: null };
const planning: Planning = {
  goal: "Goal",
  responsible: "ana",
  agents: [
    { id: "c1", name: "Claude" },
    { id: "c2", name: "Codex" },
  ],
  tasks: [
    { ...old, id: "kept", title: "Kept", isDraft: false, isDone: true },
    { ...old, id: "draft", title: "Draft", isDraft: true, isDone: false },
  ],
};
const read = (file: object) => readPlan(JSON.stringify(file), planning);
const task = (id: string, more: object = {}) => ({
  ...{ id, title: `Do ${id}`, agent: "Claude", ...more },
});

test("an agent's file becomes tasks that wait for each other", () => {
  const plan = read({
    replaces: ["T2"],
    tasks: [
      task("a", { waitsFor: ["b", "T1"], title: " Two\n words " }),
      task("b", { agent: "codex", checks: ["It works "], files: ["a.ts"] }),
    ],
  });
  assert.ok(typeof plan === "object", String(plan));
  const [a, b] = plan.tasks;
  assert.deepEqual(plan.replaces, ["draft"]);
  assert.deepEqual(a, {
    ...{ ...nothing, id: a!.id, title: "Two words", agentId: "c1" },
    ...{ responsible: "ana", waitsFor: [b!.id, "kept"] },
  });
  assert.deepEqual(
    [b!.agentId, b!.checks, b!.files],
    ["c2", ["It works"], ["a.ts"]],
  );
});

test("the agent hears what is wrong with its file", () => {
  assert.match(String(readPlan("{", planning)), /not valid JSON/);
  for (const [file, message] of [
    [[], /has to be a JSON object/],
    [{ tasks: [] }, /at least one task/],
    [{ tasks: Array(31).fill(task("a")) }, /too many/],
    [{ tasks: [task("a"), task("a")] }, /a is used twice/],
    [{ tasks: [task("T1")] }, /T1 is used twice/],
    [{ tasks: [task("a", { title: "" })] }, /"title" of a/],
    [{ tasks: [task("a", { agent: "Eve" })] }, /one of: Claude, Codex/],
    [{ tasks: [task("a", { checks: "x" })] }, /"checks" of a/],
    [{ tasks: [task("a", { waitsFor: ["b"] })] }, /names b/],
    [{ replaces: ["T1"], tasks: [task("a")] }, /T1 is not a draft/],
    [{ replaces: ["T9"], tasks: [task("a")] }, /no task T9/],
    [
      { replaces: ["T2"], tasks: [task("a", { waitsFor: ["T2"] })] },
      /names T2/,
    ],
    [
      {
        tasks: [task("a", { waitsFor: ["b"] }), task("b", { waitsFor: ["a"] })],
      },
      /“Do a” → “Do b” → “Do a”/,
    ],
  ] as const)
    assert.match(String(read(file)), message);
});
