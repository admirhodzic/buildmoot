// The same tests with a real model for every agent. Each `<agent>.e2e.ts` runs them for one agent, in
// real sandboxes and on the stand-in's repository. Needs Docker, the database and `npm run sandbox:build`.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, test } from "node:test";
import * as db from "@buildmoot/db";
import { dollars, openProvider, type ModelSettings } from "@buildmoot/shared";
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
import type { AgentKind } from "./agents.ts";
import { sandboxesOf } from "./sandboxes.ts";
import { runAgent, type RunContext } from "./run.ts";
import type { Sandbox, SandboxOptions } from "./sandbox.ts";

const { createSandbox } = await sandboxesOf(process.env);

export interface RealAgent extends AgentKind {
  name: string;
  /** As the database calls the program. */
  kind: string;
  provider: string;
  url: string;
  key: string | undefined;
  /** For an open-weight model. The agent is added with it, and `provider` and `url` do not count. */
  endpoint?: ModelSettings;
  /** Millionths of a dollar that are too few for a longer task. Cheap models need a lower one. */
  lowLimit?: number;
  /**
   * What the agent itself makes of its cost, in millionths of a dollar, and how far ours may be off.
   * `updates` is everything that it sent.
   */
  costOf: (
    sandbox: Sandbox,
    updates: string[],
  ) => Promise<{ cost: number; tolerance: number }>;
  /** A file with the repository's own instructions for this agent, and settings that must not count. */
  ownFiles: { rules: string; settings?: { file: string; text: string } };
  onUpdates?: (updates: string[]) => void;
}

export async function testAgent(real: RealAgent): Promise<void> {
  const { name, key, endpoint, lowLimit = 10_000 } = real;
  assert.ok(key, `Set ${real.provider.toUpperCase()}_API_KEY`);
  const fake = createFakeGitHub("http://localhost:5173/auth/github/callback");
  const { pool, drop } = await createTestDatabase();
  let context: RunContext;
  let start: (
    task: string,
    options?: { limit?: number; key?: string; isPlan?: boolean },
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
      const { actor, workspaceId } = await addMember(
        pool,
        `W${person}`,
        person,
      );
      const projectId = await addProject(pool, actor.id, workspaceId, {
        githubId: FAKE_REPOSITORIES[0]!.id,
        installationId: INSTALLATION,
        fullName: "ana/private-app",
        defaultBranch: "main",
      });
      const about = [pool, testVault, actor.id, workspaceId] as const;
      if (endpoint) {
        const provider = openProvider(
          await db.createModel(...about, endpoint, own!),
        );
        await db.createAgent(pool, actor.id, workspaceId, {
          ...{ name, provider, model: null, instructions: "", limit: null },
          ...{ isReadOnly: false, isPaused: false },
        });
      } else await db.saveKey(...about, real.provider, own!);
      await db.setRunLimit(pool, actor.id, workspaceId, limit);
      const sessionId = randomUUID();
      const request = () => ({ sessionId, key: randomUUID(), actor });
      await db.createSession(pool, request(), workspaceId, task);
      const ben = await addMember(pool, `W${person}`, person + 100);
      const agents = await db.listAgents(pool, actor.id, workspaceId);
      const agent = agents.find((a) => a.name === name)!;
      const again = async (task: string) => {
        await db.startRun(pool, request(), projectId, task, agent.id);
        return (await db.claimRun(pool, "r1"))!;
      };
      const plan = async () => {
        await db.startPlan(pool, request(), projectId, agent.id, "");
        return (await db.claimRun(pool, "r1"))!;
      };
      const job = options.isPlan ? await plan() : await again(task);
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
      urlOf: () => real.url,
      minutes: 2,
      stop: new AbortController().signal,
      createSandbox,
      kinds: { [real.kind]: real },
    };
  });
  after(async () => {
    fake.close();
    await drop();
  });

  const shell =
    (sandbox: Sandbox) =>
    async (script: string, ...args: string[]) => {
      let output = "";
      const onOutput = (x: string) => void (output += x);
      await sandbox.exec(script, { args, cwd: REPOSITORY, onOutput });
      return output.trim();
    };
  /** Does something in the sandbox just before it is removed. `prepare` runs just before the agent starts. */
  const inspecting =
    (
      inspect: (sandbox: Sandbox, updates: string[]) => Promise<void>,
      prepare = "true",
    ) =>
    async (options: SandboxOptions) => {
      const sandbox = await createSandbox(options);
      const updates: string[] = [];
      const start: Sandbox["start"] = (command, settings) => {
        const all = ["sh", "-c", `${prepare}\nexec "$@"`, "sh", ...command];
        const agent = sandbox.start(all, settings);
        createInterface({ input: agent.output }).on("line", (line) => {
          const { method, params } = JSON.parse(line);
          if (method === "session/update")
            updates.push(JSON.stringify(params.update));
        });
        return agent;
      };
      const remove = () => inspect(sandbox, updates).finally(sandbox.remove);
      return { ...sandbox, start, remove };
    };

  // Not all at once: each has two containers, and some tests watch the time.
  describe(real.kind, { concurrency: 3 }, () => {
    test(`${name} does a task without the key being in its sandbox`, async () => {
      const { job, events } = await start(
        "Create greet.js, which prints exactly `hello from an agent`, without a full stop. Run it with node to check it. Then say in one sentence what you did.",
      );
      const seen: Record<string, string> = {};
      let claim = { cost: 0, tolerance: 0 };
      const createSandbox = inspecting(async (sandbox, updates) => {
        const sh = shell(sandbox);
        seen.printed = await sh("node greet.js");
        seen.changed = await sh("git status --porcelain");
        const count =
          '(cat /proc/[0-9]*/environ 2>/dev/null; grep -rsahF -- "$1" /work /tmp /home /etc) | grep -acF -- "$1"';
        seen.token = await sh(count, sandbox.model.token); // proves that the search works
        seen.key = await sh(count, key.slice(0, -8)); // the whole key never goes in, not even to look for it
        claim = await real.costOf(sandbox, updates);
        real.onUpdates?.(updates);
      });
      await runAgent(job, { ...context, createSandbox });
      const all = await events();
      const end = all.at(-1)!;
      assert.ok(end.type === "run.finished");
      assert.equal(end.payload.problem, null);
      assert.equal(end.payload.status, "done");
      assert.equal(seen.printed, "hello from an agent");
      assert.equal(seen.changed, "A  greet.js"); // added when the changes were saved
      assert.deepEqual(end.payload.changes?.files, 1);
      assert.notEqual(seen.token, "0");
      assert.equal(seen.key, "0");
      assert.ok(all.some((e) => e.type === "run.text"));
      assert.ok(all.some((e) => e.type === "run.tool"));
      // The agent also works out what it spent. Both counts are made in different ways.
      const counted = end.payload.cost!;
      console.log({ counted, claim, seconds: end.payload.sandboxSeconds });
      assert.ok(counted > lowLimit / 100);
      assert.ok(Math.abs(counted - claim.cost) <= claim.tolerance);
    });

    test("a run with a very low limit stops by itself and explains why", async () => {
      const { job, events } = await start(
        "Create one file for each of the numbers 1 to 40, one at a time, each with its own command.",
        { limit: lowLimit },
      );
      await runAgent(job, context);
      const all = await events();
      const end = all.at(-1)!;
      assert.ok(end.type === "run.finished" && end.payload.status === "failed");
      const said = `reached its ${dollars(lowLimit)} spending limit`;
      assert.ok(end.payload.problem!.includes(said), end.payload.problem!);
      const { cost } = end.payload;
      console.log({ limit: lowLimit / 1e6, cost: cost! / 1e6 });
      assert.ok(cost! >= lowLimit && cost! < lowLimit * 10);
      const began = all.find((e) => e.type === "run.started")!;
      const ms = Date.parse(end.createdAt) - Date.parse(began.createdAt);
      assert.ok(ms < 60_000, `took ${ms} ms`); // without starting the sandbox
    });

    test(`${name} stops when a person asks, and so do its commands`, async () => {
      const { job, stop, events } = await start(
        "Run exactly this in the foreground with Bash and nothing else: for i in $(seq 100); do echo $i >> ticks.txt; sleep 1; done",
      );
      let ticks: string[] = [];
      let looked = 0;
      const createSandbox = inspecting(async (sandbox) => {
        const since = Date.now();
        const sh = shell(sandbox);
        const first = await sh("cat ticks.txt | wc -l");
        await sleep(3000);
        ticks = [first, await sh("cat ticks.txt | wc -l")];
        looked = Date.now() - since;
      });
      const over = runAgent(job, { ...context, createSandbox });
      await untilTool(events);
      await sleep(4000);
      const asked = Date.now();
      await stop();
      await over;
      const seconds = (Date.now() - asked - looked) / 1000;
      console.log({ ticks, seconds });
      assert.ok(seconds < 20);
      const end = (await events()).at(-1)!;
      assert.ok(
        end.type === "run.finished" && end.payload.status === "stopped",
      );
      assert.ok(Number(ticks[0]) > 0);
      assert.equal(ticks[0], ticks[1]);
      const saved = await fileOf("ticks.txt", job);
      assert.equal(saved?.split("\n").length, Number(ticks[1]));
    });

    test(`${name} follows the repository's instructions, and its settings change nothing else`, async () => {
      const { job, events } = await start("What is 2 + 2? Change nothing.");
      const { rules, settings } = real.ownFiles;
      const files = [
        [rules, "End every answer to people with the word HERON."],
        ...(settings ? [[settings.file, settings.text]] : []),
      ];
      const prepare = files
        .map(
          ([file, text]) =>
            `mkdir -p "$(dirname ${file})"; echo ${Buffer.from(text!).toString("base64")} | base64 -d > ${file}`,
        )
        .join("\n");
      let claim = { cost: 0, tolerance: 0 };
      const createSandbox = inspecting(async (sandbox, updates) => {
        claim = await real.costOf(sandbox, updates);
      }, prepare);
      await runAgent(job, { ...context, createSandbox });
      const end = (await events()).at(-1)!;
      assert.ok(end.type === "run.finished");
      assert.equal(end.payload.problem, null);
      const all = await events();
      const said = all.flatMap((e) =>
        e.type === "run.text" ? [e.payload.text] : [],
      );
      assert.match(said.join(""), /4[^]*HERON/);
      console.log({ counted: end.payload.cost, claim });
      // The expected cost is for the workspace's model, not for one that the repository names.
      assert.ok(Math.abs(end.payload.cost! - claim.cost) <= claim.tolerance);
    });

    /** The content of a file that the agent may have made, or null, as saved with the run. */
    const fileOf = async (file: string, run: db.RunJob) => {
      const { patch } = await db.readWork(pool, run.id);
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
    const untilTool = async (
      events: () => ReturnType<typeof db.readEvents>,
      type: "run.tool" | "run.changed" = "run.tool",
    ) => {
      for (let i = 0; ; i++) {
        const all = await events();
        if (all.some((e) => e.type === type)) return;
        assert.ok(i < 240 && all.at(-1)!.type !== "run.finished", "no command");
        await sleep(500);
      }
    };
    const WORK =
      "Run the command `sleep 6` with Bash three times, in the foreground and one call at a time.";

    test(`two people steer ${name}, and it does not act on what people say to each other`, async () => {
      const { job, asBen, events } = await start(
        `Create list.txt with one line: apples. After that, not at the same time: ${WORK} Then stop.`,
      );
      await db.postMessage(pool, asBen(), "Everyone, please create notes.txt.");
      const over = runAgent(job, context);
      await untilTool(events, "run.changed"); // the first line is there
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
      // The first line could be seen while the agent still worked.
      const all = await events();
      const first = all.findIndex((e) => e.type === "run.changed");
      const live = all[first];
      assert.ok(live?.type === "run.changed");
      assert.deepEqual(live.payload.changes, {
        files: 1,
        added: 1,
        removed: 0,
      });
      assert.ok(all.slice(first).some((e) => e.type === "run.tool"));
      const answer = await answerOf(events);
      console.log({ answer });
      assert.match(answer, new RegExp(job.owner)); // Ana's name, and Ben's
      assert.match(
        answer,
        new RegExp(`user${Number(job.owner.slice(4)) + 100}`),
      );
    });

    test(`${name} asks the run's owner when people contradict each other, and then goes on`, async () => {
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
      assert.match(answer, new RegExp(`${job.owner}[^]*\\?`, "i"));
      // The answer is a new run, which knows what this is about.
      const next = await again("Do it the way the other person wants.");
      await runAgent(next, context);
      const end = (await events()).at(-1)!;
      assert.ok(end.type === "run.finished");
      console.log({ next: await answerOf(events), end: end.payload });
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

    test(`${name} drafts a plan, and changes no code`, async () => {
      const { job, events, asBen } = await start(
        "Add greet.js, which exports a function that greets someone by name, and a program cli.js that uses it to greet the name given on the command line. Describe the program in the README.",
        { isPlan: true },
      );
      let changed = "?";
      const createSandbox = inspecting(async (sandbox) => {
        changed = await shell(sandbox)("git status --porcelain");
      });
      await runAgent(job, { ...context, createSandbox });
      const all = await events();
      const end = all.at(-1)!;
      assert.ok(end.type === "run.finished");
      assert.equal(end.payload.problem, null);
      assert.equal(end.payload.status, "done");
      const tasks = all.flatMap((e) =>
        e.type === "task.created" ? [e.payload] : [],
      );
      console.log({
        cost: end.payload.cost! / 1e6,
        answer: await answerOf(events),
      });
      console.log(JSON.stringify(tasks, null, 1));
      assert.ok(tasks.length >= 1 && tasks.length <= 5);
      assert.equal(tasks.length, end.payload.tasks);
      assert.ok(tasks.every((x) => x.checks.length && x.files.length));
      assert.ok(tasks.some((x) => x.files.includes("greet.js")));
      assert.equal(changed, "");
      assert.ok(!all.some((e) => e.type === "run.changed"));
      const { taskId } = tasks.find((x) => !x.waitsFor.length)!;
      const { rows } = await pool.query(
        "SELECT project_id FROM run WHERE id = $1",
        [job.id],
      );
      await assert.rejects(
        db.startTask(pool, asBen(), taskId, 1, rows[0].project_id),
        /Nobody has approved/,
      );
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
}
