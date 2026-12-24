import assert from "node:assert/strict";
import { test } from "node:test";
import { mentionsClaude } from "./mentions.ts";

test("only a real mention is for Claude", () => {
  for (const text of [
    "@Claude fix it",
    "Can you do this, @claude?",
    "(@CLAUDE) stop.",
    "First line\n@Claude: second",
    "Thanks @claude.",
  ])
    assert.equal(mentionsClaude(text), true, text);
  for (const text of [
    "",
    "Claude did well",
    "ask claude",
    "ana@claude.ai",
    "@claude.ai",
    "@claude-code is a package",
    "@claudette",
    "npm i x/@claude",
    "@ claude",
  ])
    assert.equal(mentionsClaude(text), false, text);
});
