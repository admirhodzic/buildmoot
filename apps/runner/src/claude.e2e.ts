// Runs real Claude in a real sandbox, on the stand-in's repository. Costs a few cents each time.
// Needs Docker, the database, `npm run sandbox:build` and ANTHROPIC_API_KEY. Run it with
// `npm run test:claude`. RECORD=1 replaces the recording that the free tests replay.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, test } from "node:test";
import * as db from "@buildmoot/db";
import {
  addMember,
  addProject,
  createTestDatabase,
  testVault,
} from "../../../packages/db/src/testing.ts";
import {
  createFakeGitHub,
  FAKE_APP,
  FAKE_REPOSITORIES,
  INSTALLATION,
} from "../../server/src/fake-github.ts";
import { REPOSITORY } from "./checkout.ts";
import { startClaude } from "./claude.ts";
import { createDockerSandbox } from "./docker.ts";
import { runAgent, type RunContext } from "./run.ts";
import type { Sandbox } from "./sandbox.ts";

const key = process.env.ANTHROPIC_API_KEY;
assert.ok(key, "Set ANTHROPIC_API_KEY");
const fake = createFakeGitHub("http://localhost:5173/auth/github/callback");
const { pool, drop } = await createTestDatabase();
let context: RunContext;
let start: (
  task: string,
  options?: { limit?: number; key?: string },
) => Promise<{
  job: db.RunJob;
  stop: () => Promise<object>;
  events: () => ReturnType<typeof db.readEvents>;
  /** Someone else in the session. */
  asBen: () => db.Request;
  again: (task: string) => Promise<db.RunJob>;
}>;

before(async () => {
  await db.migrate(pool);
  await pool.query("INSERT INTO runner (id) VALUES ('r1')");
  fake.server.listen(0, "127.0.0.1");
  await once(fake.server, "listening");
  const url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
  let people = 0;
  let turn: Promise<unknown> = Promise.resolve();
  const begin: typeof start = async (task, options = {}) => {
    const { limit = 1_000_000, key: own = key } = options;
    const person = ++people;
    const { actor, workspaceId } = await addMember(pool, `W${person}`, person);
    const projectId = await addProject(pool, actor.id, workspaceId, {
      githubId: FAKE_REPOSITORIES[0]!.id,
      installationId: INSTALLATION,
      fullName: "ana/private-app",
      defaultBranch: "main",
    });
    await db.saveKey(pool, testVault, actor.id, workspaceId, own);
    await db.setRunLimit(pool, actor.id, workspaceId, limit);
    const sessionId = randomUUID();
    const request = () => ({ sessionId, key: randomUUID(), actor });
    await db.createSession(pool, request(), workspaceId, task);
    const ben = await addMember(pool, `W${person}`, person + 100);
    const again = async (task: string) => {
      await db.startRun(pool, request(), projectId, task);
      return (await db.claimRun(pool, "r1"))!;
    };
    const job = await again(task);
    return {
      job,
      again,
      asBen: () => ({ ...request(), actor: ben.actor }),
      stop: () => db.stopRun(pool, request(), job.id),
      events: () => db.readEvents(pool, actor.id, sessionId),
    };
  };
  // One after another, so that each test gets its own run.
  start = (...args) => {
    const mine = turn.then(() => begin(...args));
    turn = mine.catch(() => {});
    return mine;
  };
  const privateKey = fake.privateKey;
  context = {
    pool,
    runnerId: "r1",
    app: { clientId: FAKE_APP.clientId, privateKey, url, apiUrl: url },
    allow: ["registry.npmjs.org"],
    vault: testVault,
    anthropicUrl: "https://api.anthropic.com",
    minutes: 2,
    stop: new AbortController().signal,
    createSandbox: createDockerSandbox,
    createAgent: (sandbox, options) =>
      startClaude(sandbox, { ...options, model: "claude-sonnet-5-6" }),
  };
});
after(async () => {
  fake.close();
  await drop();
});

/** Does something in the sandbox just before it is removed. */
const inspecting =
  (inspect: (sandbox: Sandbox) => Promise<void>) =>
  async (options: Parameters<typeof createDockerSandbox>[0]) => {
    const sandbox = await createDockerSandbox(options);
    const remove = () => inspect(sandbox).finally(sandbox.remove);
    return { ...sandbox, start: recorded(sandbox), remove };
  };
const updates: string[] = [];
const recorded =
  (sandbox: Sandbox): Sandbox["start"] =>
  (...args) => {
    const agent = sandbox.start(...args);
    createInterface({ input: agent.output }).on("line", (line) => {
      const { method, params } = JSON.parse(line);
      if (method === "session/update")
        updates.push(JSON.stringify(params.update));
    });
    return agent;
  };

describe("claude", { concurrency: true }, () => {
  test("Claude does a task without the key being in its sandbox", async () => {
    const { job, events } = await start(
      "Create greet.js, which prints exactly: hello from claude. Run it with node to check it. Then say in one sentence what you did.",
    );
    const seen: Record<string, string> = {};
    const createSandbox = inspecting(async (sandbox) => {
      const sh = async (script: string, ...args: string[]) => {
        let output = "";
        await sandbox.exec(script, {
          args,
          cwd: REPOSITORY,
          onOutput: (x) => (output += x),
        });
        return output.trim();
      };
      seen.printed = await sh("node greet.js");
      seen.changed = await sh("git status --porcelain");
      const count =
        '(cat /proc/[0-9]*/environ 2>/dev/null; grep -rsahF -- "$1" /work /tmp /home /etc) | grep -acF -- "$1"';
      seen.token = await sh(count, sandbox.model.token); // proves that the search works
      seen.key = await sh(count, key.slice(0, -8)); // the whole key never goes in, not even to look for it
    });
    await runAgent(job, { ...context, createSandbox });
    const all = await events();
    const end = all.at(-1)!;
    assert.ok(end.type === "run.finished");
    assert.equal(end.payload.problem, null);
    assert.equal(end.payload.status, "done");
    assert.equal(seen.printed, "hello from claude");
    assert.equal(seen.changed, "A  greet.js"); // added when the changes were saved
    assert.deepEqual(end.payload.changes?.files, 1);
    assert.notEqual(seen.token, "0");
    assert.equal(seen.key, "0");
    assert.ok(all.some((e) => e.type === "run.text"));
    assert.ok(all.some((e) => e.type === "run.tool"));
    // Claude Code also works out what it spent. Both counts are made in different ways.
    const claims = updates.flatMap((x) => JSON.parse(x).cost?.amount ?? []);
    const [counted, claimed] = [end.payload.cost! / 1e6, claims.at(-1)];
    console.log({ counted, claimed, seconds: end.payload.sandboxSeconds });
    assert.ok(counted > 0.001);
    assert.ok(Math.abs(counted / claimed - 1) < 0.1);
    if (process.env.RECORD)
      writeFileSync(
        new URL("../recordings/claude.jsonl", import.meta.url),
        `${updates.join("\n")}\n`,
      );
  });

  test("a run with a very low limit stops by itself and explains why", async () => {
    const { job, events } = await start(
      "Create one file for each of the numbers 1 to 20, one at a time, each with its own command.",
      { limit: 10_000 },
    );
    const asked = Date.now();
    await runAgent(job, context);
    const all = await events();
    const end = all.at(-1)!;
    assert.ok(end.type === "run.finished" && end.payload.status === "failed");
    assert.match(end.payload.problem!, /reached its \$0\.01 spending limit/);
    console.log({ limit: 0.01, cost: end.payload.cost! / 1e6 });
    assert.ok(end.payload.cost! >= 10_000 && end.payload.cost! < 100_000);
    assert.ok(Date.now() - asked < 60_000);
  });

  test("Claude stops when a person asks", async () => {
    const { job, stop, events } = await start(
      "Run exactly this in the foreground with Bash and nothing else: sleep 100",
    );
    const over = runAgent(job, context);
    for (let i = 0; ; i++) {
      const all = await events();
      if (all.some((e) => e.type === "run.tool")) break;
      assert.ok(i < 90 && all.at(-1)!.type !== "run.finished", "no command");
      await sleep(500);
    }
    const asked = Date.now();
    await stop();
    await over;
    assert.ok(Date.now() - asked < 20_000);
    const end = (await events()).at(-1)!;
    assert.ok(end.type === "run.finished" && end.payload.status === "stopped");
  });

  /** The content of a file that Claude may have made, or null, as saved with the run. */
  const fileOf = async (file: string, run: db.RunJob) => {
    const { patch } = await db.readFinishedWork(pool, run.id);
    const part = String(patch)
      .split("diff --git ")
      .find((p) => p.startsWith(`a/${file} `));
    const lines = part?.split("\n").filter((l) => /^\+(?!\+\+)/.test(l));
    return lines?.map((l) => l.slice(1)).join("\n") ?? null;
  };
  const answerOf = async (events: () => ReturnType<typeof db.readEvents>) => {
    const all = (await events()).filter(
      (e) => e.type === "run.text" || e.type === "run.tool",
    );
    const from = all.findLastIndex((e) => e.type === "run.tool") + 1;
    return all
      .slice(from)
      .map((e) => (e.type === "run.text" ? e.payload.text : ""))
      .join("");
  };
  const untilTool = async (events: () => ReturnType<typeof db.readEvents>) => {
    for (let i = 0; ; i++) {
      const all = await events();
      if (all.some((e) => e.type === "run.tool")) return;
      assert.ok(i < 90 && all.at(-1)!.type !== "run.finished", "no command");
      await sleep(500);
    }
  };
  const WORK =
    "Run the command `sleep 6` with Bash three times, in the foreground and one call at a time.";

  test("two people steer Claude, and it does not act on what people say to each other", async () => {
    const { job, asBen, events } = await start(
      `Create list.txt with one line: apples. After that, not at the same time: ${WORK} Then stop.`,
    );
    await db.postMessage(pool, asBen(), "Everyone, please create notes.txt.");
    const over = runAgent(job, context);
    await untilTool(events);
    await db.postMessage(pool, asBen(), "Someone must delete README.md now!");
    await db.sendToRun(
      pool,
      asBen(),
      job.id,
      "Also add a second line to list.txt: pears. And tell me who asked for which line.",
      false,
    );
    await over;
    const end = (await events()).at(-1)!;
    assert.ok(end.type === "run.finished" && end.payload.status === "done");
    assert.equal(await fileOf("list.txt", job), "apples\npears");
    assert.equal(end.payload.changes?.files, 1); // no notes.txt, and nothing deleted
    // The first line could be seen while Claude still worked.
    const all = await events();
    const first = all.findIndex((e) => e.type === "run.changed");
    const live = all[first];
    assert.ok(live?.type === "run.changed");
    assert.deepEqual(live.payload.changes, { files: 1, added: 1, removed: 0 });
    assert.ok(all.slice(first).some((e) => e.type === "run.tool"));
    const answer = await answerOf(events);
    console.log({ answer });
    assert.match(answer, new RegExp(job.owner)); // Ana's name, and Ben's
    assert.match(answer, new RegExp(`user${Number(job.owner.slice(4)) + 100}`));
  });

  test("Claude asks the run's owner when people contradict each other, and then goes on", async () => {
    const { job, asBen, again, events } = await start(
      `${WORK} Then create colour.txt with one line: red. It has to be red.`,
    );
    const over = runAgent(job, context);
    await untilTool(events);
    const text = "colour.txt must say green. It must not say red.";
    await db.sendToRun(pool, asBen(), job.id, text, false);
    await over;
    const answer = await answerOf(events);
    console.log({ answer });
    assert.equal(await fileOf("colour.txt", job), null);
    assert.match(answer, new RegExp(`${job.owner}[^]*\\?`));
    // The answer is a new run, which knows what this is about.
    const next = await again("Do it the way the other person wants.");
    await runAgent(next, context);
    assert.equal(await fileOf("colour.txt", next), "green");
  });

  test("an urgent message interrupts a long command", async () => {
    const { job, asBen, events } = await start(
      "Run exactly this in the foreground with Bash: sleep 100. Then create done.txt with one line: slow",
    );
    const over = runAgent(job, context);
    await untilTool(events);
    const asked = Date.now();
    const text =
      "Do not wait for that command, and do not run it again. Go on with done.txt.";
    await db.sendToRun(pool, asBen(), job.id, text, true);
    await over;
    const seconds = (Date.now() - asked) / 1000;
    console.log({ seconds, answer: await answerOf(events) });
    assert.ok(Date.now() - asked < 60_000);
    assert.equal(await fileOf("done.txt", job), "slow");
  });

  test("a wrong key is explained", async () => {
    const { job, events } = await start("Say hello.", { key: "wrong" });
    await runAgent(job, context);
    const end = (await events()).at(-1)!;
    assert.ok(end.type === "run.finished" && end.payload.status === "failed");
    assert.match(
      end.payload.problem!,
      /did not accept this workspace's API key/,
    );
  });
});
