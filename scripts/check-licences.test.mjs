import assert from "node:assert/strict";
import { test } from "node:test";
import { findBlocked } from "./check-licences.mjs";

const lock = (packages) => ({ packages });

test("accepts ordinary dependencies", () => {
  assert.deepEqual(
    findBlocked(lock({ "": {}, "node_modules/prettier": {} })),
    [],
  );
});

test("finds direct, nested and platform-specific packages", () => {
  assert.deepEqual(
    findBlocked(
      lock({
        "node_modules/@anthropic-ai/claude-code": {},
        "node_modules/x/node_modules/@anthropic-ai/claude-agent-sdk": {},
        "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64": {},
      }),
    ),
    [
      "@anthropic-ai/claude-agent-sdk",
      "@anthropic-ai/claude-agent-sdk-linux-x64",
      "@anthropic-ai/claude-code",
    ],
  );
});

test("finds a blocked package installed under another name", () => {
  assert.deepEqual(
    findBlocked(
      lock({ "node_modules/agent": { name: "@anthropic-ai/claude-code" } }),
    ),
    ["@anthropic-ai/claude-code"],
  );
});
