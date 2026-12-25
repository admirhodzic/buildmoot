import assert from "node:assert/strict";
import { test } from "node:test";
import { mentionedAgents, withoutMentions } from "./mentions.ts";

const CLAUDE = { name: "Claude" };
const mentionsClaude = (text: string) =>
  mentionedAgents(text, [CLAUDE]).length === 1;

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

test("each agent is found by its own name", () => {
  const agents = ["Claude", "Codex", "Codex-2"].map((name) => ({ name }));
  const names = (text: string) =>
    mentionedAgents(text, agents).map((a) => a.name);
  assert.deepEqual(names("@codex fix it"), ["Codex"]);
  assert.deepEqual(names("@Codex-2 fix it"), ["Codex-2"]);
  assert.deepEqual(names("@codex, ask @claude"), ["Claude", "Codex"]);
  assert.deepEqual(names("@Gemini fix it"), []);
  assert.equal(
    withoutMentions("@codex: fix @Codex-2", "Codex"),
    "fix @Codex-2",
  );
});
