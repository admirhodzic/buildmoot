import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  claimCheckout,
  claimPublication,
  claimRun,
  createPool,
  createVault,
  failAbandonedPublications,
  failAbandonedRuns,
  finishCheckout,
  finishPublication,
  migrate,
  PublicationEnded,
} from "@buildmoot/db";
import { reportError } from "@buildmoot/shared";
import { runCheckout } from "./checkout.ts";
import { startClaude } from "./claude.ts";
import {
  createDockerSandbox,
  dockerProblem,
  dockerVersion,
  removeExpiredSandboxes,
} from "./docker.ts";
import type { GitHubApp } from "./github.ts";
import { beat, signOff } from "./heartbeat.ts";
import { publish } from "./publish.ts";
import { runAgent } from "./run.ts";

const { env } = process;
const id = randomUUID();
const pool = createPool();
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => stop.abort());
const log = (level: string, message: string) =>
  console.log(JSON.stringify({ level, service: "runner", message, id }));

const app: GitHubApp | null =
  env.GITHUB_CLIENT_ID && env.GITHUB_PRIVATE_KEY_FILE
    ? {
        clientId: env.GITHUB_CLIENT_ID,
        privateKey: readFileSync(env.GITHUB_PRIVATE_KEY_FILE, "utf8"),
        url: env.GITHUB_URL || "https://github.com",
        apiUrl: env.GITHUB_API_URL || "https://api.github.com",
      }
    : null;
const vault = createVault(env.KEY_ENCRYPTION_KEY);
const anthropicUrl = env.ANTHROPIC_URL || "https://api.anthropic.com";
const model = env.CLAUDE_MODEL || "claude-sonnet-5-6";
const RUNS_AT_ONCE = 2;
const allow = (
  env.SANDBOX_ALLOW || "registry.npmjs.org,pypi.org,files.pythonhosted.org"
).split(",");

/** Repeats `work` until the runner stops. The database may go away for a while, so errors do not end it. */
async function repeat(seconds: number, work: () => Promise<void>) {
  while (!stop.signal.aborted) {
    await work().catch((error: unknown) => reportError("runner", error));
    await sleep(seconds * 1000, undefined, { signal: stop.signal }).catch(
      () => {},
    );
  }
}

let ready = false;
const heartbeat = repeat(5, async () => {
  if (!ready) await migrate(pool);
  await beat(pool, id);
  if (!ready) log("info", "ready");
  ready = true;
});
const sandboxes = {
  app,
  allow,
  stop: stop.signal,
  createSandbox: createDockerSandbox,
};
const checkouts = repeat(1, async () => {
  const job = ready ? await claimCheckout(pool, id) : null;
  if (!job) return;
  const result = await runCheckout(job, { ...sandboxes, minutes: 15 });
  await finishCheckout(pool, job.id, result);
});
const runs = Array.from({ length: RUNS_AT_ONCE }, () =>
  repeat(1, async () => {
    const job = ready ? await claimRun(pool, id) : null;
    if (!job) return;
    await runAgent(job, {
      ...sandboxes,
      pool,
      runnerId: id,
      vault,
      anthropicUrl,
      minutes: 30,
      createAgent: (sandbox, options) =>
        startClaude(sandbox, { ...options, model }),
    });
  }),
);
const publications = repeat(1, async () => {
  const job = ready ? await claimPublication(pool, id) : null;
  if (!job) return;
  const result = await publish(job, app, stop.signal);
  for (let attempt = 1; ; attempt++) {
    try {
      return await finishPublication(pool, id, job, result);
    } catch (error) {
      if (attempt === 5 || error instanceof PublicationEnded) throw error;
      await sleep(attempt * 1000);
    }
  }
});
const abandoned = repeat(10, async () => {
  if (!ready) return;
  await failAbandonedRuns(pool);
  await failAbandonedPublications(pool);
});
const cleanUp = repeat(600, () => removeExpiredSandboxes());
if (!app)
  log(
    "warning",
    "GITHUB_PRIVATE_KEY_FILE is not set, so repositories cannot be opened",
  );
if (!vault)
  log(
    "warning",
    "KEY_ENCRYPTION_KEY is not set, so the keys of workspaces cannot be opened",
  );
void dockerVersion().then(
  (version) => {
    const problem = dockerProblem(version);
    if (problem) log("warning", problem);
  },
  () => log("warning", "Docker is not available, so sandboxes cannot start"),
);

await Promise.all([
  ...[heartbeat, checkouts, publications, ...runs, abandoned, cleanUp],
]);
await signOff(pool, id).catch((error: unknown) => reportError("runner", error));
await pool.end();
