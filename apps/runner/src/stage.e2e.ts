// Rehearses failures with the real backend and runner, real sandboxes and real Claude, on the
// stand-in's repository. No accepted message may be lost. Costs up to about a dollar.
// Needs what claude.e2e.ts needs. Run it with `npm run test:stage`.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import * as db from "@buildmoot/db";
import type { EventType, SessionEvent } from "@buildmoot/shared";
import {
  addMember,
  addProject,
  createTestDatabase,
} from "../../../packages/db/src/testing.ts";
import {
  createFakeGitHub,
  FAKE_APP,
  FAKE_REPOSITORIES,
  INSTALLATION,
} from "../../server/src/fake-github.ts";
import { followSession, type LiveState } from "../../web/src/live.ts";

const realKey = process.env.ANTHROPIC_API_KEY!;
assert.ok(realKey, "Set ANTHROPIC_API_KEY");
const BAD_KEY = `sk-ant-api03-${"0".repeat(80)}`;
const main = (app: string) =>
  fileURLToPath(new URL(`../../${app}/src/main.ts`, import.meta.url));

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}
async function until<T>(
  what: string,
  check: () => Promise<T> | T,
  seconds = 100,
): Promise<NonNullable<T>> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const found = await check();
    if (found) return found;
    assert.ok(Date.now() < end, `This did not happen in time: ${what}`);
    await sleep(200);
  }
}

/** A person's network, which can break in the ways that networks do. */
async function createNetwork(port: number) {
  const open = new Set<Socket>();
  let state: "up" | "down" | "answers are lost" = "up";
  const server = createServer((near) => {
    if (state === "down") return near.destroy();
    const far = connect(port, "127.0.0.1");
    for (const [from, to] of [
      [near, far],
      [far, near],
    ] as const) {
      open.add(from);
      from
        .on("error", () => {})
        .on("close", () => {
          open.delete(from);
          to.destroy();
        });
      from.on("data", (data) => {
        if (from === far && state === "answers are lost") near.destroy();
        else to.write(data);
      });
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    set(next: typeof state) {
      state = next;
      if (next === "down") for (const socket of open) socket.destroy();
    },
    close() {
      for (const socket of open) socket.destroy();
      server.close();
    },
  };
}

async function setup(t: TestContext, key = realKey, openAiKey?: string) {
  const { pool, drop } = await createTestDatabase();
  const folder = mkdtempSync(path.join(tmpdir(), "buildmoot-stage-"));
  const fake = createFakeGitHub("http://localhost:5173/auth/github/callback");
  fake.server.listen(0, "127.0.0.1");
  await once(fake.server, "listening");
  const gitHub = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
  const secret = randomBytes(32).toString("base64");
  const keyFile = path.join(folder, "app.pem");
  writeFileSync(keyFile, fake.privateKey);
  const { rows } = await pool.query("SELECT current_database() AS name");
  await db.migrate(pool);

  const port = await freePort();
  const publicUrl = `http://localhost:${port}`;
  const env = { ...process.env };
  for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "DATABASE_URL"])
    delete env[name];
  const programs = new Set<ChildProcess>();
  let log = "";
  const launch = (app: string, ...args: string[]) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", main(app), ...args],
      {
        env: {
          ...env,
          ...{ PGDATABASE: rows[0].name, PUBLIC_URL: publicUrl },
          ...{ GITHUB_CLIENT_ID: FAKE_APP.clientId, GITHUB_URL: gitHub },
          ...{ GITHUB_API_URL: gitHub, GITHUB_PRIVATE_KEY_FILE: keyFile },
          KEY_ENCRYPTION_KEY: secret,
        },
      },
    );
    for (const out of [child.stdout, child.stderr])
      out.on("data", (text) => (log += `[${app}] ${text}`));
    programs.add(child);
    return child;
  };
  const healthy = () =>
    until("the backend and runner are ready", async () => {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`).catch(
        () => null,
      );
      return r?.ok && (await r.json()).runner === "ok";
    });
  let backend = launch("server", String(port));
  let runner = launch("runner");

  const ana = await addMember(pool, "Team", 1);
  const ben = await addMember(pool, "Team", 2);
  const projectId = await addProject(pool, ana.actor.id, ana.workspaceId, {
    ...{ githubId: FAKE_REPOSITORIES[0]!.id, installationId: INSTALLATION },
    ...{ fullName: "ana/private-app", defaultBranch: "main" },
  });
  const vault = db.createVault(secret)!;
  await db.saveKey(
    pool,
    vault,
    ana.actor.id,
    ana.workspaceId,
    "anthropic",
    key,
  );
  if (openAiKey)
    await db.saveKey(
      ...([pool, vault, ana.actor.id, ana.workspaceId] as const),
      ...(["openai", openAiKey] as const),
    );
  await db.setRunLimit(pool, ana.actor.id, ana.workspaceId, 1_000_000);
  const sessionId = randomUUID();
  const created = { sessionId, key: "goal", actor: ana.actor };
  await db.createSession(pool, created, ana.workspaceId, "Stage test");
  const network = await createNetwork(port);
  await healthy();

  /** Everything the backend said yes to, by the text that was sent. */
  const accepted: string[] = [];
  /** A person at a browser, with the same live updates as the web app. */
  const person = ({ token }: typeof ana, at: number) => {
    const headers = { cookie: `buildmoot=${token}`, origin: publicUrl };
    let state: LiveState | undefined;
    const Socket = WebSocket as unknown as new (
      url: string,
      options: object,
    ) => WebSocket;
    const session = followSession({
      connect: (after) =>
        new Socket(
          `ws://127.0.0.1:${at}/api/sessions/${sessionId}/live?after=${after}`,
          { headers },
        ),
      onChange: (next) => (state = next),
      mayRetry: async () => true,
    });
    const call = (method: string, route: string, body: object) =>
      fetch(`http://127.0.0.1:${at}${route}`, {
        method,
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    /** Sends again with the same key until there is an answer, as a person would press Send again. */
    const send = async (route: string, body: object) => {
      const key = randomUUID();
      const r = await until("an answer from the backend", () =>
        call("POST", `/api/sessions/${sessionId}/${route}`, {
          key,
          ...body,
        }).catch(() => null),
      );
      assert.ok(r.ok, `${route}: ${r.status} ${await r.text()}`);
      if ("text" in body) accepted.push(String(body.text));
    };
    return { session, call, send, events: () => state?.events ?? [] };
  };
  const [anasBrowser, bensBrowser] = [
    person(ana, network.port),
    person(ben, port),
  ];
  t.after(async () => {
    if (process.env.DEBUG) console.log(log.slice(-6000));
    anasBrowser.session.stop();
    bensBrowser.session.stop();
    network.close();
    // The runner cannot be asked to stop on Windows, so what it leaves is removed here.
    for (const program of programs) program.kill("SIGKILL");
    for (const name of await sandboxes()) removeSandbox(name);
    fake.close();
    await drop();
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  });

  const read = async () => {
    const all: SessionEvent[] = [];
    for (;;) {
      const last = all.at(-1)?.seq ?? 0;
      const next = await db.readEvents(pool, ana.actor.id, sessionId, last);
      if (!next.length) return all;
      all.push(...next);
    }
  };
  const find = async <T extends EventType>(type: T) =>
    (await read()).filter((e) => e.type === type) as Extract<
      SessionEvent,
      { type: T }
    >[];

  // Files with names of their own show which sandbox and which changes belong to this test.
  const mark = randomBytes(4).toString("hex");
  const [one, two] = [`one-${mark}.txt`, `two-${mark}.txt`];
  const docker = (...args: string[]) =>
    execFileSync("docker", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  const sandboxes = async () =>
    docker("ps", "--format", "{{.Names}}", "--filter", "name=^buildmoot-")
      .split("\n")
      .filter((name) => /^buildmoot-[0-9a-f-]{36}$/.test(name))
      .filter((name) => {
        try {
          docker("exec", name, "test", "-e", `/work/repository/${one}`);
          return true;
        } catch {
          return false;
        }
      });
  const removeSandbox = (name: string) => {
    docker("rm", "--force", "--volumes", name, `${name}-proxy`);
    try {
      docker("network", "rm", name);
    } catch {} // the runner was first
  };

  const latest = async () => (await find("run.requested")).at(-1)!.payload;
  const ended = async (runId: string) =>
    (await find("run.finished")).find((e) => e.payload.runId === runId)
      ?.payload;
  return {
    ...{ ana: anasBrowser, ben: bensBrowser, network, fake, one, two },
    ...{
      accepted,
      find,
      sandboxes,
      docker,
      ended,
      latest,
      workspaceId: ana.workspaceId,
    },
    ...{ pool, actor: ana.actor, sessionId, projectId, mark },
    /** Starts a run that takes a while, and waits until Claude is busy with it. */
    async start() {
      const task = `Create ${one} with one line: one. After that, not at the same time, run the command \`sleep 25\` in the foreground. Then say "finished".`;
      await anasBrowser.send("runs", { projectId, task });
      return latest();
    },
    isBusy: () =>
      until("Claude is waiting for its command", async () => {
        const tools = await find("run.tool");
        return tools.some(
          ({ payload: { title, status } }) =>
            title.includes("sleep") && status === "running",
        );
      }),
    askForMore: (runId: string) =>
      bensBrowser.send(`runs/${runId}/messages`, {
        text: `Also create ${two} with one line: two.`,
        urgent: false,
      }),
    async retry(runId: string) {
      await anasBrowser.send(`runs/${runId}/retry`, {});
      return latest();
    },
    async filesOf(runId: string) {
      const patch = await db.readChanges(
        ...([pool, ana.actor.id, sessionId, runId] as const),
      );
      return [...String(patch).matchAll(/^diff --git a\/(\S+)/gm)].map(
        (m) => m[1],
      );
    },
    killBackend: async () => {
      const gone = once(backend, "exit");
      backend.kill("SIGKILL");
      await gone;
    },
    /** As when the computer loses power. */
    killRunner: async () => {
      const gone = once(runner, "exit");
      runner.kill("SIGKILL");
      await gone;
    },
    startRunner: () => void (runner = launch("runner")),
    restartBackend: async () => {
      backend = launch("server", String(port));
      await healthy();
    },
    /** What was accepted is there once, and both people see the same complete history. */
    async check() {
      const all = await read();
      const said = all.flatMap((e) =>
        e.type === "message.posted" ? [e.payload.text] : [],
      );
      assert.deepEqual(said.toSorted(), accepted.toSorted());
      assert.deepEqual(
        all.map((e) => e.seq),
        all.map((_, i) => i + 1),
      );
      for (const { events } of [anasBrowser, bensBrowser]) {
        await until("everything is shown", () => events().length >= all.length);
        assert.deepEqual(events(), all);
      }
    },
  };
}

describe("stage", { concurrency: true }, () => {
  test("a lost connection loses no message and sends none twice", async (t) => {
    const s = await setup(t);
    const { runId } = await s.start();
    await s.isBusy();
    // The backend gets Ana's message, but she never hears back, and then she is offline.
    s.network.set("answers are lost");
    const text = `Also create ${s.two} with one line: two.`;
    const sending = s.ana.send(`runs/${runId}/messages`, {
      text,
      urgent: false,
    });
    await until("the message arrives", async () =>
      (await s.find("message.posted")).some((e) => e.payload.text === text),
    );
    s.network.set("down");
    await s.ben.send("messages", { text: "Ana is offline" });
    const before = s.ana.events().length;
    await sleep(4000);
    assert.equal(s.ana.events().length, before);
    s.network.set("up");
    await sending;
    const end = await until("the run ends", () => s.ended(runId));
    assert.equal(end.status, "done", end.problem ?? "");
    assert.deepEqual(await s.filesOf(runId), [s.one, s.two]);
    await s.check();

    // The finished work joins once Ana approves it, and then Ben sends it to GitHub.
    await s.ana.send(`runs/${runId}/approve`, {});
    await until("the work joins", async () =>
      (await s.find("merge.finished")).at(0),
    );
    const title = { title: "Add two files" };
    await s.ben.send(`runs/${runId}/pull-request`, title);
    await until("the pull request opens", () => s.fake.pulls.length, 30);
    await until("everyone hears of it", async () =>
      (await s.find("pull_request.opened")).at(0),
    );
    await s.check();
  });

  test("a backend restart loses no message, and Claude carries on", async (t) => {
    const s = await setup(t);
    const { runId } = await s.start();
    await s.isBusy();
    const talk = async ({ send }: typeof s.ana, name: string) => {
      for (let i = 0; i < 40; i++) {
        await send("messages", { text: `${name} ${i}` });
        await sleep(50);
      }
    };
    const talking = [talk(s.ana, "ana"), talk(s.ben, "ben")];
    await sleep(700);
    await s.killBackend();
    const asking = s.askForMore(runId); // while nothing answers
    await sleep(4000);
    await s.restartBackend();
    await Promise.all([...talking, asking]);
    const end = await until("the run ends", () => s.ended(runId));
    assert.equal(end.status, "done", end.problem ?? "");
    assert.deepEqual(await s.filesOf(runId), [s.one, s.two]);
    await s.check();
  });

  test("after a crashed sandbox, a retry does everything that people asked for", async (t) => {
    const s = await setup(t);
    const { runId } = await s.start();
    await s.isBusy();
    await s.askForMore(runId);
    await until("Claude has the message", async () =>
      (await s.find("run.message_delivered")).at(0),
    );
    await until("the changes are saved", async () =>
      (await s.find("run.changed")).at(0),
    );
    const [name] = await s.sandboxes();
    s.docker("kill", name!);
    const end = await until("the run ends", () => s.ended(runId), 40);
    assert.equal(end.status, "failed");
    t.diagnostic(`People read: ${end.problem}`);
    assert.match(end.problem!, /sandbox/);
    assert.ok((await s.filesOf(runId)).includes(s.one)); // as last seen
    await s.ana.send("messages", { text: "It crashed. I will try again." });
    await s.check();

    const again = await s.retry(runId);
    const result = await until("the retry ends", () => s.ended(again.runId));
    assert.equal(result.status, "done", result.problem ?? "");
    assert.deepEqual(await s.filesOf(again.runId), [s.one, s.two]);
    await s.check();
  });

  test("after an invalid key is replaced, a retry does everything that people asked for", async (t) => {
    const s = await setup(t, BAD_KEY);
    const { runId } = await s.start();
    await s.askForMore(runId);
    const end = await until("the run ends", () => s.ended(runId));
    assert.equal(end.status, "failed");
    assert.match(end.problem!, /did not accept this workspace's API key/);
    await s.check();

    const route = `/api/workspaces/${s.workspaceId}/keys/anthropic`;
    const refused = await s.ana.call("PUT", route, { key: BAD_KEY });
    assert.equal(refused.status, 422);
    const saved = await s.ana.call("PUT", route, { key: realKey });
    assert.equal(saved.status, 204);
    const again = await s.retry(runId);
    const result = await until("the retry ends", () => s.ended(again.runId));
    assert.equal(result.status, "done", result.problem ?? "");
    assert.deepEqual(await s.filesOf(again.runId), [s.one, s.two]);
    await s.check();
  });
});

test("a runner and backend that crash in the middle of a merge neither lose nor repeat work", async (t) => {
  const s = await setup(t);
  const { pool, actor, sessionId, projectId } = s;
  const by = () => ({ sessionId, key: randomUUID(), actor });
  await db.changeProject(pool, actor.id, projectId, {
    ...{
      setupCommand: "",
      checkCommand: "sleep 6; ls",
      autoReview: false,
      instructions: "",
    },
  });
  // Finished work of two tasks, as if agents had done it.
  await pool.query(
    "INSERT INTO runner (id, last_seen_at) VALUES ('test', now() + interval '1 hour')",
  );
  await s.killRunner(); // so that it does not take these runs
  const runs = [];
  for (const file of [s.one, s.two]) {
    const { runId } = await db.startRun(pool, by(), projectId, file);
    const job = (await db.claimRun(pool, "test"))!;
    const payload = { commit: s.fake.commit };
    await db.recordProgress(pool, "test", job, 1, {
      ...({ type: "run.started", payload } as const),
    });
    const patch = Buffer.from(
      `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+x\n`,
    );
    await db.finishRun(pool, "test", job, 2, {
      ...{ status: "done", problem: null, cost: 0, sandboxSeconds: 0 },
      changes: { files: 1, added: 1, removed: 0, patch },
    });
    runs.push(runId);
  }
  await Promise.all(runs.map((id) => s.ana.send(`runs/${id}/approve`, {})));
  s.startRunner();
  await until("the first one is being checked", async () =>
    (await s.sandboxes()).at(0),
  );
  await Promise.all([s.killRunner(), s.killBackend()]);
  s.startRunner();
  await s.restartBackend();
  const joined = () => s.find("merge.finished");
  await until("both have joined", async () => (await joined()).length === 2);
  await sleep(2000); // nothing more comes
  const approved = (await s.find("work.approved")).map((e) => e.payload.runId);
  assert.deepEqual(
    (await joined()).map((e) => [e.payload.runId, e.payload.result]),
    approved.map((id) => [id, "joined"]),
  );
  assert.equal((await s.find("merge.started")).length, 3); // the first one twice
  const code = await db.readCode(pool, actor.id, sessionId, approved[1]!);
  for (const file of [s.one, s.two])
    assert.equal(String(code).split(`+++ b/${file}`).length, 2);
  await s.check();
});

// After the others, because it needs the memory of several sandboxes itself.
test("three tasks at work do not see each other or messages for others, a fourth waits, and a stop or crash ends only one", async (t) => {
  const s = await setup(t);
  const { pool, actor, sessionId, projectId, mark, docker } = s;
  const by = () => ({ sessionId, key: randomUUID(), actor });
  const [claude] = await db.listAgents(pool, actor.id, s.workspaceId);
  const seen = [];
  for (const name of ["a", "b", "c", "d"]) {
    const file = `${name}-${mark}.txt`;
    const description = `Create ${file} with one line: ${name}. After that, not at the same time, run the command \`sleep 30; ls *-${mark}.txt > seen-${name}.txt\` in the foreground. Then say "finished".`;
    const task = {
      ...{ title: `Add ${file}`, description, checks: [], files: [file] },
      ...{ waitsFor: [], responsible: null, agentId: claude!.id },
    };
    const { taskId } = await db.createTask(pool, by(), task);
    seen.push({ taskId, version: 1 });
  }
  await db.approvePlan(pool, by(), seen);
  await s.ana.send("plan/start", { tasks: seen, projectId });
  const runs = (await s.find("run.requested")).map((e) => e.payload.runId);
  const [a, b, c, d] = runs as [string, string, string, string];
  assert.equal(runs.length, 4);

  const sleeping = async () => {
    const tools = (await s.find("run.tool")).filter(
      ({ payload: { title, status } }) =>
        title.includes("sleep") && status === "running",
    );
    return new Set(tools.map((e) => e.payload.runId));
  };
  await until("three wait for their commands", async () => {
    return (await sleeping()).size === 3;
  });
  const taken = async () =>
    (await s.find("run.preparing")).map((e) => e.payload.runId).toSorted();
  assert.deepEqual(await taken(), [a, b, c].toSorted());

  const extra = `extra-${mark}.md`;
  const text = `Also create ${extra} with one line: extra.`;
  await s.ben.send(`runs/${a}/messages`, { text, urgent: false });

  // The sandbox that holds b's file crashes, and a person stops c.
  const names = docker(
    "ps",
    "--format",
    "{{.Names}}",
    "--filter",
    "name=^buildmoot-",
  );
  const crashed = names.split("\n").filter((name) => {
    try {
      docker("exec", name, "test", "-e", `/work/repository/b-${mark}.txt`);
      return true;
    } catch {
      return false;
    }
  });
  assert.equal(crashed.length, 1);
  await s.ben.send(`runs/${c}/stop`, {});
  docker("kill", crashed[0]!);
  const ends = await Promise.all(
    runs.map((id) => until("every run ends", () => s.ended(id), 150)),
  );
  assert.deepEqual(
    ends.map((end) => [end.status, end.code]),
    [
      ["done", "separate"],
      ["failed", undefined],
      ["stopped", undefined],
      ["done", "separate"],
    ],
  );
  assert.equal((await taken()).length, 4);

  const patchOf = async (id: string) =>
    String(await db.readChanges(pool, actor.id, sessionId, id));
  assert.ok((await s.filesOf(a)).includes(extra));
  assert.ok(!(await s.filesOf(d)).includes(extra));
  const list = async (id: string, name: string) =>
    (await patchOf(id))
      .split(`+++ b/seen-${name}.txt`)[1]!
      .match(/^\+[a-d]-.*$/gm);
  assert.deepEqual(await list(a, "a"), [`+a-${mark}.txt`]);
  assert.deepEqual(await list(d, "d"), [`+d-${mark}.txt`]);
  await s.check();
});

const openAiKey = process.env.OPENAI_API_KEY;
const both = {
  skip: !openAiKey && "Set OPENAI_API_KEY too",
  concurrency: 2,
};
describe("Claude and Codex together", both, () => {
  test("an invalid key of one provider does not touch the other's run", async (t) => {
    const bad = `sk-proj-${"0".repeat(80)}`;
    const s = await setup(t, realKey, bad);
    const { pool, actor, projectId, mark } = s;
    const agents = await db.listAgents(pool, actor.id, s.workspaceId);
    const start = async (name: string) => {
      const agentId = agents.find((a) => a.name === name)!.id;
      const task = `Create ${name}-${mark}.txt with one line: ${name}. Do nothing else.`;
      await s.ana.send("runs", { projectId, task, agentId });
      return (await s.latest()).runId;
    };
    const [codex, claude] = [await start("Codex"), await start("Claude")];
    const text = `Also create ${s.two} with one line: two.`;
    await s.ben.send(`runs/${codex}/messages`, { text, urgent: false });
    const failed = await until("Codex stops", () => s.ended(codex));
    assert.equal(failed.status, "failed");
    assert.match(failed.problem!, /did not accept this workspace's API key/);
    const done = await until("Claude ends", () => s.ended(claude));
    assert.equal(done.status, "done", done.problem ?? "");

    const route = `/api/workspaces/${s.workspaceId}/keys/openai`;
    const saved = await s.ana.call("PUT", route, { key: openAiKey });
    assert.equal(saved.status, 204);
    const again = await s.retry(codex);
    const end = await until("Codex ends", () => s.ended(again.runId));
    assert.equal(end.status, "done", end.problem ?? "");
    const files = [`Codex-${mark}.txt`, s.two];
    assert.deepEqual(await s.filesOf(again.runId), files);
    await s.check();
  });

  test("Claude and Codex finish a feature with a conflict and a failed check, up to its pull request", async (t) => {
    const s = await setup(t, realKey, openAiKey);
    const { pool, actor, sessionId, projectId, fake } = s;
    const by = () => ({ sessionId, key: randomUUID(), actor });
    const agents = await db.listAgents(pool, actor.id, s.workspaceId);
    const settings = { setupCommand: "", checkCommand: "node --test" };
    const change = (autoReview: boolean) =>
      db.changeProject(pool, actor.id, projectId, {
        ...settings,
        instructions: "",
        autoReview,
      });
    await change(false);
    const add = async (
      ...[title, agent, description, file, waitsFor]: [
        ...[title: string, agent: string, description: string, file: string],
        waitsFor: string[],
      ]
    ) => {
      const agentId = agents.find((a) => a.name === agent)!.id;
      const { taskId } = await db.createTask(pool, by(), {
        ...{ title, description, checks: ["`node --test` succeeds"] },
        ...{ files: [file], waitsFor, responsible: null, agentId },
      });
      return taskId;
    };
    const base = await add(
      ...(["Work out the fee", "Claude"] as const),
      "Create fee.mjs, which exports the function fee(days): 10 cents for each day that a book is late, as a number. Test it in fee.test.mjs with fee(0) and fee(3).",
      ...(["fee.mjs", []] as [string, string[]]),
    );
    const cap = await add(
      ...(["Never more than 500 cents", "Claude"] as const),
      "Change the function in fee.mjs so that a fee is never more than 500 cents. Test this in a new file cap.test.mjs, only with fee(400).",
      ...(["fee.mjs", [base]] as [string, string[]]),
    );
    const free = await add(
      ...(["The first 2 days are free", "Codex"] as const),
      "Change the function in fee.mjs so that the first 2 days cost nothing: fee(2) is 0 and fee(3) is 10. Correct fee.test.mjs for that.",
      ...(["fee.mjs", [base]] as [string, string[]]),
    );
    const letter = await add(
      ...(["Write the sentence for a letter", "Codex"] as const),
      "Create letter.mjs, which exports the function sentence(days). It uses fee from fee.mjs: sentence(3) is exactly `3 days late: 30 cents`. Test exactly that in letter.test.mjs.",
      ...(["letter.mjs", [base]] as [string, string[]]),
    );
    const plan = [base, cap, free, letter].map((taskId) => ({
      ...{ taskId, version: 1 },
    }));
    await s.ana.send("plan/approve", { tasks: plan });
    await s.ana.send("plan/start", { tasks: plan, projectId });

    const newest = async (taskId: string) =>
      (await s.find("run.requested")).findLast(
        (e) => e.payload.taskId === taskId && !e.payload.reviews,
      )?.payload.runId;
    const joined = async () =>
      (await s.find("merge.finished"))
        .filter((e) => e.payload.result === "joined")
        .map((e) => e.payload.runId);
    /** Waits for each version of a task's work and approves it, until it has joined. */
    const see = async (taskId: string) => {
      for (let handled = ""; ;) {
        const runId = await until(
          "there is new work, or it has joined",
          async () => {
            const id = await newest(taskId);
            const isOver = (await joined()).includes(handled);
            return isOver ? "joined" : id !== handled ? id : null;
          },
          150,
        );
        if (runId === "joined") return;
        const end = await until("the work ends", () => s.ended(runId), 240);
        assert.equal(end.status, "done", end.problem ?? "");
        handled = runId;
        if (end.asks) {
          const text =
            "All rules hold together: the first 2 days cost nothing, each day after them 10 cents, and a fee is never more than 500 cents. Correct every test and sentence that says otherwise.";
          await s.ben.send(`runs/${runId}/revise`, { text, findings: [] });
          s.accepted.pop(); // it is no message, but part of a run
        } else await s.ben.send(`runs/${runId}/approve`, {});
      }
    };
    await see(base);
    const three = [cap, free, letter];
    await until("three runs work at once", async () => {
      const ids = await Promise.all(three.map(newest));
      const taken = (await s.find("run.preparing")).map((e) => e.payload.runId);
      return ids.every((id) => id && taken.includes(id));
    });
    await change(true); // reviews from here on, which wait for a free place
    const letterRun = (await newest(letter))!;
    const text =
      "Also add the comment `// For letters` at the top of letter.mjs.";
    await s.ben.send(`runs/${letterRun}/messages`, { text, urgent: false });
    await s.killBackend();
    await sleep(3000);
    await s.restartBackend();
    await see(cap);
    await see(free);
    await see(letter); // its test is about the fee before the free days

    const results = (await s.find("merge.finished")).map(
      (e) => e.payload.result,
    );
    t.diagnostic(`Merges: ${results.join(", ")}`);
    assert.ok(results.includes("conflict") && results.includes("checks"));
    assert.equal(results.filter((r) => r === "joined").length, 4);
    const last = (await joined()).at(-1)!;
    await s.ana.send(`runs/${last}/pull-request`, { title: "Late fees" });
    await until("the pull request opens", async () => {
      const problem = (await s.find("pull_request.failed")).at(0);
      assert.ok(!problem, problem?.payload.problem);
      return (await s.find("pull_request.opened")).at(0);
    });
    const [pull] = fake.pulls;
    t.diagnostic(pull!.body);
    const copy = mkdtempSync(path.join(tmpdir(), "buildmoot-feature-"));
    t.after(() =>
      rmSync(copy, { recursive: true, force: true, maxRetries: 3 }),
    );
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", copy, ...args], { encoding: "utf8" });
    git("clone", "--quiet", "--branch", pull!.head.ref, fake.bare, ".");
    const log = git("log", "--reverse", "--format=%s", "origin/main..HEAD");
    assert.deepEqual(log.trim().split("\n"), [
      ...["Work out the fee", "Never more than 500 cents"],
      ...["The first 2 days are free", "Write the sentence for a letter"],
    ]);
    const script = `import { fee } from "./fee.mjs"; import { sentence } from "./letter.mjs"; console.log([2, 3, 52, 500].map(fee).join(), sentence(3));`;
    const node = (...args: string[]) =>
      execFileSync(process.execPath, args, { cwd: copy, encoding: "utf8" });
    writeFileSync(path.join(copy, "check.mjs"), script);
    assert.equal(node("check.mjs"), "0,10,500,500 3 days late: 10 cents\n");
    assert.match(git("show", "HEAD:letter.mjs"), /^\/\/ For letters/);
    const { rows } = await pool.query(
      "SELECT sum(cost_micros)::int AS cost FROM run",
    );
    t.diagnostic(`All runs cost $${rows[0].cost / 1e6}`);
    await s.check();
  });
});
