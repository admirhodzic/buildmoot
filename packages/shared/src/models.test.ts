import assert from "node:assert/strict";
import { test } from "node:test";
import { dollars, isTested, TESTED_MODELS, tidyAddress } from "./index.ts";

test("an address of an API is tidied, and anything else is not one", () => {
  for (const [text, address] of [
    [" https://openrouter.ai/api/v1/ ", "https://openrouter.ai/api/v1"],
    ["https://EXAMPLE.com", "https://example.com"],
    ["https://example.com:8443/v1", "https://example.com:8443/v1"],
    ["https://2130706433/v1", "https://127.0.0.1/v1"],
    ["example.com/v1", null],
    ["ftp://example.com", null],
    ["https://someone@example.com", null],
    ["https://example.com/v1?key=1", null],
    ["https://example.com/v1#x", null],
    ["", null],
  ] as const)
    assert.equal(tidyAddress(text), address, text);
});

test("a tested model counts as tested only where it was tested", () => {
  const [glm] = TESTED_MODELS;
  assert.ok(isTested({ ...glm!, name: "Ours" }));
  assert.ok(!isTested({ ...glm!, host: "other" }));
  assert.ok(!isTested({ ...glm!, url: "https://example.com/v1" }));
  for (const { url } of TESTED_MODELS) assert.equal(tidyAddress(url), url);
});

test("small amounts are not shown as nothing", () => {
  const amounts = [0, 3, 1000, 10_000, 15_000, 73_300, 100_000, 5_000_000];
  assert.deepEqual(amounts.map(dollars), [
    ...["$0.00", "$0.0001", "$0.001", "$0.01"],
    ...["$0.015", "$0.0733", "$0.10", "$5.00"],
  ]);
});
