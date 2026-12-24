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

async function setup(t: TestContext, key = realKey) {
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
  const { ANTHROPIC_API_KEY: _, DATABASE_URL: __, ...env } = process.env;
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
  const runner = launch("runner");

  const ana = await addMember(pool, "Team", 1);
  const ben = await addMember(pool, "Team", 2);
  const projectId = await addProject(pool, ana.actor.id, ana.workspaceId, {
    ...{ githubId: FAKE_REPOSITORIES[0]!.id, installationId: INSTALLATION },
    ...{ fullName: "ana/private-app", defaultBranch: "main" },
  });
  const vault = db.createVault(secret)!;
  await db.saveKey(pool, vault, ana.actor.id, ana.workspaceId, key);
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
    ...{ ana: anasBrowser, ben: bensBrowser, network, runner, fake, one, two },
    ...{ find, sandboxes, docker, ended, latest, workspaceId: ana.workspaceId },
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

    // The finished work goes to GitHub.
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

    const route = `/api/workspaces/${s.workspaceId}/key`;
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
