import assert from "node:assert/strict";
import { test } from "node:test";
import { shortName } from "./index.ts";

test("a long text gets a short name", () => {
  const cases = {
    "Fix the login page": "Fix the login page",
    "  \n": "",
    "@Claude fix the login page.\nIt is slow.": "fix the login page",
    "@Codex: look, ana@claude.ai wrote": "look, ana@claude.ai wrote",
    "## Launch plan\n\nWe need…": "Launch plan",
    "Write a launch plan. Use my notes, and keep it short.":
      "Write a launch plan",
    "Hi. Can you look at the invoices?": "Hi. Can you look at the invoices?",
    "Please go through all of the invoices from last year and find those that nobody paid":
      "Please go through all of the invoices from last year and…",
    [`${"x".repeat(80)}`]: `${"x".repeat(59)}…`,
  };
  for (const [text, name] of Object.entries(cases))
    assert.equal(shortName(text), name);
});
