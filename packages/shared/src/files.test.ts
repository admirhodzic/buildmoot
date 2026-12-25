import assert from "node:assert/strict";
import { test } from "node:test";
import {
  freeName,
  lookOf,
  nameProblem,
  readText,
  tidyName,
  typeOf,
} from "./files.ts";

test("names that a computer cannot use are refused, or put right", () => {
  for (const good of ["plan.md", "a/b c.txt", "Žurnal 2.docx", "Makefile"])
    assert.equal(nameProblem(good), null, good);
  const bad = ["", "/x", "x/", "../x", "a/../b", ".git", "a:b", "a\\b", "x."];
  for (const name of [...bad, "a\nb", "\u202Ex", "x".repeat(201)])
    assert.notEqual(nameProblem(name), null, JSON.stringify(name));
  for (const name of [...bad, "...", "a\nb.md", `${"x".repeat(500)}.md`])
    assert.equal(nameProblem(tidyName(name)), null, JSON.stringify(name));
  assert.equal(tidyName("Shot 12:30.png"), "Shot 12-30.png");
  assert.ok(tidyName(`${"x".repeat(500)}.docx`).endsWith("x.docx"));
});

test("a taken name gets the next free number", () => {
  const taken = new Set(["a.md", "a 2.md", "b"]);
  const free = (name: string) => freeName(name, (n) => taken.has(n));
  assert.deepEqual(["a.md", "b", "x.md"].map(free), ["a 3.md", "b 2", "x.md"]);
});

test("only text is read as text, and only known kinds are shown", () => {
  assert.equal(readText(new TextEncoder().encode("Žao")), "Žao");
  assert.equal(readText(new Uint8Array([0xff, 0xfe])), null);
  assert.equal(readText(new Uint8Array([65, 0])), null);
  assert.equal(lookOf("a.MD", true), "markdown");
  assert.equal(lookOf("a.html", false), "none");
  assert.equal(lookOf("a.ts", true), "text");
  assert.equal(typeOf("a.js"), null);
});
