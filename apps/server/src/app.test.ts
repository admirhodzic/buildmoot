import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { migrate } from "@buildmoot/db";
import { createTestDatabase } from "@buildmoot/db/testing";
import { beat, signOff } from "../../runner/src/heartbeat.ts";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";

async function setup(t: TestContext) {
  const { pool, drop } = await createTestDatabase();
  const reports: unknown[][] = [];
  const app = createApp(
    pool,
    loadConfig({}),
    (...args) => void reports.push(args),
  );
  t.after(async () => {
    await app.close();
    await drop();
  });
  await migrate(pool);
  const health = async () => {
    const r = await app.inject("/api/health");
    return [r.statusCode, r.json()];
  };
  return { app, pool, reports, health };
}

test("health follows the runner", async (t) => {
  const { pool, health } = await setup(t);
  assert.deepEqual(await health(), [200, { database: "ok", runner: "down" }]);
  await beat(pool, "r1");
  assert.deepEqual(await health(), [200, { database: "ok", runner: "ok" }]);
  await pool.query(
    "UPDATE runner SET last_seen_at = now() - interval '16 seconds'",
  );
  assert.deepEqual(await health(), [200, { database: "ok", runner: "down" }]);
  await beat(pool, "r1");
  assert.deepEqual(await health(), [200, { database: "ok", runner: "ok" }]);
  await signOff(pool, "r1");
  assert.deepEqual(await health(), [200, { database: "ok", runner: "down" }]);
});

test("health reports a lost database", async (t) => {
  const { pool, health, reports } = await setup(t);
  await pool.end();
  assert.deepEqual(await health(), [
    503,
    { database: "down", runner: "unknown" },
  ]);
  assert.equal(reports.length, 1);
});

test("health does not wait long for a database that is too busy to answer", async (t) => {
  const { pool, health } = await setup(t);
  const held = await Promise.all(
    Array.from({ length: 10 }, () => pool.connect()),
  );
  const started = Date.now();
  assert.deepEqual(await health(), [
    503,
    { database: "down", runner: "unknown" },
  ]);
  assert.ok(Date.now() - started < 4500);
  for (const client of held) client.release();
});

test("browser errors are reported, checked and capped", async (t) => {
  const { app, reports } = await setup(t);
  const send = (payload: object) =>
    app.inject({ method: "POST", url: "/api/client-errors", payload });
  assert.equal(
    (await send({ message: "boom", stack: "at x", path: "/" })).statusCode,
    204,
  );
  assert.deepEqual(reports, [["web", "boom", { stack: "at x", path: "/" }]]);
  assert.equal((await send({ path: "/" })).statusCode, 400);
  for (let i = 0; i < 59; i++) await send({ message: "again", path: "/" });
  assert.equal(
    (await send({ message: "too many", path: "/" })).statusCode,
    429,
  );
  assert.equal(reports.length, 60);
});

test("an unexpected error is reported but its details stay private", async (t) => {
  const { app, reports } = await setup(t);
  app.get("/api/broken", () => {
    throw new Error("internal detail");
  });
  const r = await app.inject("/api/broken");
  assert.equal(r.statusCode, 500);
  assert.deepEqual(r.json(), { error: "Something went wrong" });
  assert.equal(reports.length, 1);
});
