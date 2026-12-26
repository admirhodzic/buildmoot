import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  claimCheckout,
  claimMerge,
  claimPublication,
  claimRun,
  createPool,
  createVault,
  failAbandonedPublications,
  failAbandonedRuns,
  finishCheckout,
  finishMerge,
  finishPublication,
  MergeEnded,
  migrate,
  PublicationEnded,
  readStep,
  releaseMerge,
  requeueAbandonedMerges,
} from "@buildmoot/db";
import { networkOf, providerUrl, reportError } from "@buildmoot/shared";
import { agentKinds } from "./agents.ts";
import { runCheckout } from "./checkout.ts";
import {
  createDockerSandbox,
  dockerProblem,
  dockerVersion,
  removeExpiredSandboxes,
} from "./docker.ts";
import type { GitHubApp } from "./github.ts";
import { beat, signOff } from "./heartbeat.ts";
import { runMerge } from "./merge.ts";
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
const kinds = agentKinds(env);
/** On this computer, for all workspaces together. Each sandbox can use up to 2 GB of memory. */
const RUNS_AT_ONCE = Number(env.RUNS_AT_ONCE) || 3;
const allow = (
  env.SANDBOX_ALLOW || "registry.npmjs.org,pypi.org,files.pythonhosted.org"
).split(",");

const network = networkOf(env);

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
      urlOf: (provider) => providerUrl(provider, env),
      ...{ network, kinds },
      minutes: 30,
    });
  }),
);
/** Saves a result. The database may go away for a moment, so it tries for a while. */
async function save(
  work: () => Promise<void>,
  isOver: (error: unknown) => boolean,
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (isOver(error)) return; // someone took it back, or another runner has it now
      if (attempt === 5) throw error;
      await sleep(attempt * 1000);
    }
  }
}
const merges = repeat(1, async () => {
  const job = ready ? await claimMerge(pool, id) : null;
  if (!job) return;
  const result = await runMerge(job, { ...sandboxes, pool, minutes: 20 });
  await save(
    () =>
      result ? finishMerge(pool, id, job, result) : releaseMerge(pool, id, job),
    (error) => error instanceof MergeEnded,
  );
});
const publications = repeat(1, async () => {
  const job = ready ? await claimPublication(pool, id) : null;
  if (!job) return;
  const read = async (step: string) => (await readStep(pool, step)).patch;
  const result = await publish(job, app, stop.signal, read);
  await save(
    () => finishPublication(pool, id, job, result),
    (error) => error instanceof PublicationEnded,
  );
});
const abandoned = repeat(10, async () => {
  if (!ready) return;
  await failAbandonedRuns(pool);
  await failAbandonedPublications(pool);
  await requeueAbandonedMerges(pool);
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
  ...[heartbeat, checkouts, merges, publications, ...runs, abandoned, cleanUp],
]);
await signOff(pool, id).catch((error: unknown) => reportError("runner", error));
await pool.end();
