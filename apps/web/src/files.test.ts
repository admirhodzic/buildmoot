import assert from "node:assert/strict";
import { test } from "node:test";
import type { EventPayloads, SessionEvent } from "@buildmoot/shared";
import { toConversation } from "./conversation.ts";
import { commentsTask, newest, openComments, toFiles } from "./files.ts";

let seq = 0;
const event = <T extends keyof EventPayloads>(
  type: T,
  payload: EventPayloads[T],
  by = "ana",
) =>
  ({
    ...{ seq: ++seq, type, payload, causedBy: null },
    actor: { type: "person", id: by },
    createdAt: "2026-12-24T12:00:00.000Z",
  }) as SessionEvent;
const saved = (
  fileId: string,
  version: number,
  more: Partial<EventPayloads["file.saved"]> = {},
  by?: string,
) => {
  const about = { fileId, version, name: `${fileId}.md`, size: 1 };
  return event("file.saved", { ...about, isText: true, ...more }, by);
};

test("events become files with their versions and comments", () => {
  const comment = { fileId: "a", version: 2, quote: "x", text: "Why?" };
  const files = toFiles([
    saved("a", 1),
    saved("b", 1),
    saved("a", 2, { runId: "1" }, "claude"),
    event("file.commented", { commentId: "1", ...comment }),
    event("file.commented", { commentId: "2", ...comment }),
    event("file.comment_resolved", { commentId: "1" }, "ben"),
    event("file.removed", { fileId: "b" }, "ben"),
  ]);
  const a = files.get("a")!;
  assert.deepEqual([newest(a).version, newest(a).by], [2, "claude"]);
  assert.deepEqual(
    openComments(a).map((c) => c.id),
    ["2"],
  );
  assert.equal(a.comments[0]!.resolvedBy, "ben");
  assert.equal(files.get("b")!.removedBy, "ben");
});

test("the conversation shows files once: with their message, their run, or by themselves", () => {
  const { items, runs } = toConversation([
    saved("a", 1, { isAttached: true }),
    event("message.posted", {
      ...{ text: "See", files: [{ fileId: "a", version: 1 }] },
    }),
    event("run.requested", { runId: "1", task: "Do it", retryOf: null }),
    event("run.started", { runId: "1" }),
    saved("a", 2, { runId: "1" }, "claude"),
    saved("b", 1),
    saved("b", 2),
    saved("b", 3),
    saved("b", 4, {}, "ben"),
    saved("b", 5, { restores: 1 }, "ben"),
    event("file.removed", { fileId: "b" }),
  ]);
  assert.deepEqual(
    items.map((i) =>
      i.kind === "file" ? [i.what, i.by, i.versions?.join("-")] : i.kind,
    ),
    [
      "message",
      "run",
      ["added", "ana", undefined],
      ["edited", "ana", "2-3"],
      ["edited", "ben", "4-4"],
      ["restored", "ben", "5-5"],
      ["removed", "ana", undefined],
    ],
  );
  assert.deepEqual(runs[0]!.made, [{ fileId: "a", version: 2 }]);
  assert.ok(runs[0]!.hasStarted);
  assert.ok(items[0]?.kind === "message" && items[0].files.length === 1);
});

test("an agent gets each comment with what it is about", () => {
  const task = commentsTask("Claude", "plan.md", [
    { quote: "two\n words", text: "Shorter " },
    { quote: "", text: "Add a summary" },
  ]);
  assert.match(task, /^@Claude .*“plan\.md”/);
  assert.match(task, /- About “two words”: Shorter\n- Add a summary$/);
});
