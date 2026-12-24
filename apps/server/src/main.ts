import { setTimeout as sleep } from "node:timers/promises";
import { createPool, migrate } from "@buildmoot/db";
import { reportError } from "@buildmoot/shared";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";

const pool = createPool();
const app = createApp(pool, loadConfig());
const stopping = new AbortController();

async function stop() {
  stopping.abort();
  await app.close();
  await pool.end();
}
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => void stop());

try {
  const address = await app.listen({
    host: process.env.HOST ?? "127.0.0.1",
    // The development script passes a port, because tools often set PORT for the web app.
    port: Number(process.argv[2] ?? process.env.PORT ?? 3100),
  });
  console.log(
    JSON.stringify({
      level: "info",
      service: "server",
      message: "listening",
      address,
    }),
  );
} catch (error) {
  reportError("server", error);
  process.exitCode = 1;
  await stop();
}

// The database may start after the backend. Until it does, the health check reports it as down.
while (!stopping.signal.aborted) {
  try {
    await migrate(pool);
    console.log(
      JSON.stringify({
        level: "info",
        service: "server",
        message: "database ready",
      }),
    );
    break;
  } catch (error) {
    if (stopping.signal.aborted) break;
    reportError("server", error);
    await sleep(5000, undefined, { signal: stopping.signal }).catch(() => {});
  }
}
