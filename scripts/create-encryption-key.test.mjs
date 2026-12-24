import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("a secret is added once, and the rest of the file stays as it was", (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), "buildmoot-env-"));
  t.after(() => rmSync(folder, { recursive: true }));
  const file = path.join(folder, ".env");
  const script = fileURLToPath(
    new URL("create-encryption-key.mjs", import.meta.url),
  );
  const run = () =>
    execFileSync(process.execPath, [script, file], { encoding: "utf8" });
  for (const [before, expected] of [
    ["A=1", /^A=1\nKEY_ENCRYPTION_KEY=([\w+/]{43}=)\n$/],
    [
      "KEY_ENCRYPTION_KEY=\nB=$2\n",
      /^KEY_ENCRYPTION_KEY=([\w+/]{43}=)\nB=\$2\n$/,
    ],
  ]) {
    writeFileSync(file, before);
    const output = run();
    const after = readFileSync(file, "utf8");
    const [, secret] = expected.exec(after) ?? assert.fail(after);
    assert.ok(!output.includes(secret));
    assert.match(run(), /Nothing was changed/);
    assert.equal(readFileSync(file, "utf8"), after);
  }
});
