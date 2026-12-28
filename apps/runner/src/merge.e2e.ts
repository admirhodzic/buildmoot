// Combines work in real sandboxes with real Git. A script plays the agents, so this costs nothing.
// Needs Docker, the database and `npm run sandbox:build`. Runs with `npm run test:sandbox`.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { describe, test, type TestContext } from "node:test";
import * as db from "@buildmoot/db";
import type { ProjectSettings } from "@buildmoot/shared";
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
import type { AgentAdapter, AgentEvent } from "./agent.ts";
import type { AgentKind } from "./agents.ts";
import { sandboxesOf } from "./sandboxes.ts";
import { runMerge } from "./merge.ts";
import { runAgent } from "./run.ts";

const { createSandbox } = await sandboxesOf(process.env);

/** Does what the scripts say, one for each run, and answers with what the script prints. */
const scripted = (scripts: string[]): AgentKind => ({
  model: "none",
  start(sandbox, { cwd }): AgentAdapter {
    return {
      start: async () => {},
      send: async () => {},
      isWorking: () => false,
      interrupt() {},
      async *events(): AsyncGenerator<AgentEvent> {
        let text = "";
        const onOutput = (t: string) => void (text += t);
        await sandbox.exec(scripts.shift()!, { cwd, onOutput });
        yield { type: "text", text };
        yield { type: "done", reason: "finished" };
      },
    };
  },
});

async function setup(t: TestContext, settings: Partial<ProjectSettings> = {}) {
  const { pool, drop } = await createTestDatabase();
  const fake = createFakeGitHub("http://localhost:5173/auth/github/callback");
  t.after(async () => {
    fake.close();
    await drop();
  });
  await db.migrate(pool);
  await pool.query("INSERT INTO runner (id) VALUES ('r1')");
  fake.server.listen(0, "127.0.0.1");
  await once(fake.server, "listening");
  const url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
  const { actor, workspaceId } = await addMember(pool, "Team", 1);
  const projectId = await addProject(pool, actor.id, workspaceId, {
    ...{ githubId: FAKE_REPOSITORIES[0]!.id, installationId: INSTALLATION },
    ...{ fullName: "ana/private-app", defaultBranch: "main" },
  });
  const plain = {
    setupCommand: "",
    checkCommand: "",
    autoReview: false,
    instructions: "",
  };
  const change = (news: Partial<ProjectSettings>) =>
    db.changeProject(pool, actor.id, projectId, { ...plain, ...news });
  await change(settings);
  const sessionId = randomUUID();
  const by = () => ({ sessionId, key: randomUUID(), actor });
  await db.createSession(pool, by(), workspaceId, "Goal");

  const scripts: string[] = [];
  const context = {
    ...{ pool, runnerId: "r1", vault: testVault, minutes: 2 },
    app: {
      clientId: FAKE_APP.clientId,
      privateKey: fake.privateKey,
      ...{ url, apiUrl: url },
    },
    ...{ allow: [], stop: new AbortController().signal },
    urlOf: () => "http://unused",
    kinds: { claude: scripted(scripts) },
    createSandbox,
  };
  const events = () => db.readEvents(pool, actor.id, sessionId);
  /** Lets the agent of the run that waits do this. */
  const perform = async (script: string) => {
    scripts.push(script);
    const job = (await db.claimRun(pool, "r1"))!;
    assert.ok(job, "nothing waits");
    await runAgent(job, context);
    const end = (await events()).findLast((e) => e.type === "run.finished")!;
    assert.equal(end.payload.problem, null);
    const text = (await events()).flatMap((e) =>
      e.type === "run.text" && e.payload.runId === job.id
        ? [e.payload.text]
        : [],
    );
    return { job, end: end.payload, said: text.join("") };
  };
  /** Several tasks that all start from the same code. */
  const tasks = async (...list: string[]) => {
    for (const script of list)
      await db.startRun(pool, by(), projectId, `Task: ${script}`);
    const done = [];
    // One after another, because the scripts are in this order.
    for (const script of list) done.push(await perform(script));
    return done.map((x) => x.job.id);
  };
  const combine = async () => {
    const job = (await db.claimMerge(pool, "r1"))!;
    const result = (await runMerge(job, context))!;
    await db.finishMerge(pool, "r1", job, result);
    return result;
  };
  const approve = async (runId: string) => {
    await db.approveWork(pool, by(), runId);
    return combine();
  };
  const patchOf = async (runId: string, onlySince = false) =>
    String(
      await db.readChanges(
        ...([pool, actor.id, sessionId, runId, onlySince] as const),
      ),
    );
  return {
    ...{ pool, by, projectId, events, perform, tasks, approve, combine },
    ...{ patchOf, change, scripts, context, workspaceId, actor, fake },
  };
}
const patchIn = (result: db.MergeResult) =>
  result.result === "joined" ? String(result.changes.patch) : "";

describe("merge", { concurrency: 2 }, () => {
  test("tasks that changed different things join one after another, and the checks see all of it", async (t) => {
    const s = await setup(t, {
      setupCommand: "echo installed > node_modules.txt; echo '*.log' > x.log",
      // Also tries to add something that no person approved.
      checkCommand:
        "cat *.txt *.md; echo extra > extra.txt; echo hacked >> one.txt; git add --all; git -c user.name=x -c user.email=x@x.x commit -qm x",
    });
    const [one, two, three] = await s.tasks(
      "seq 1 9 > one.txt; printf 'a\\0b\\n' > data.bin",
      "git mv secret-plan.txt renamed.md; chmod +x renamed.md",
      "echo changed >> secret-plan.txt", // the same file under its old name
    );
    // Each shows only its own changes.
    assert.doesNotMatch(await s.patchOf(two!), /one\.txt|node_modules/);
    for (const id of [one, two, three]) {
      const result = await s.approve(id!);
      assert.equal(result.result, "joined", JSON.stringify(result));
    }
    const [joined, ...others] = (await s.events())
      .filter((e) => e.type === "merge.finished")
      .toReversed();
    assert.equal(others.length, 2);
    assert.ok(joined!.payload.result === "joined" && joined!.payload.checked);
    assert.equal(joined!.payload.changes!.files, 3);

    // The next task starts from everything, and changes a file of an earlier one.
    const seen =
      "ls; cat one.txt renamed.md; git status --porcelain; git log --format=%s -1; sed -i 1d one.txt";
    const [next] = await s.tasks(seen);
    const said = (await s.events()).findLast((e) => e.type === "run.text")!
      .payload.text;
    assert.match(
      said,
      /data\.bin[^]*renamed\.md[^]*1\n2\n[^]*changed\nEarlier/,
    );
    assert.doesNotMatch(said, /extra|hacked/);
    assert.match(await s.patchOf(next!), /^diff --git a\/one\.txt[^]*^-1$/m);
    const last = patchIn(await s.approve(next!));
    assert.match(last, /\+2\n[^]*\+9\n/);
    assert.doesNotMatch(last, /^\+1$|extra|hacked/m);
    assert.match(last, /old mode 100644\nnew mode 100755[^]*rename to renamed/);
  });

  test("work that fails the checks goes back, and joins once it is fixed and approved again", async (t) => {
    const s = await setup(t, {
      checkCommand:
        "if [ -e a.txt ] && [ -e b.txt ] && [ ! -e both.txt ]; then echo 'a and b need both'; exit 3; fi",
    });
    const [a, b] = await s.tasks("echo a > a.txt", "echo b > b.txt");
    assert.equal((await s.approve(a!)).result, "joined");
    const failed = await s.approve(b!);
    assert.ok(failed.result === "checks");
    assert.match(failed.output, /a and b need both/);
    const { rows } = await s.pool.query("SELECT run_id FROM code_step");
    assert.deepEqual(rows, [{ run_id: a }]);

    const fix = await s.perform("ls; echo both > both.txt");
    assert.match(fix.said, /a\.txt\nb\.txt/); // it has both now
    assert.equal(fix.job.revises, b);
    assert.match(await s.patchOf(fix.job.id), /b\.txt[^]*both\.txt/);
    assert.doesNotMatch(await s.patchOf(fix.job.id), /a\.txt/);
    assert.doesNotMatch(await s.patchOf(fix.job.id, true), /[ab]\.txt/);
    assert.deepEqual(fix.end.since, { files: 1, added: 1, removed: 0 });
    const joined = await s.approve(fix.job.id);
    assert.match(patchIn(joined), /a\.txt[^]*b\.txt[^]*both\.txt/);
  });

  test("a conflict is resolved in a new run, which shows only that as its news", async (t) => {
    const s = await setup(t);
    const [red, blue, same] = await s.tasks(
      "echo red > secret-plan.txt; echo r > r.txt",
      "echo blue > secret-plan.txt; echo b > b.txt",
      "echo green > secret-plan.txt",
    );
    await s.approve(red!);
    const conflict = await s.approve(blue!);
    assert.ok(conflict.result === "conflict");
    assert.deepEqual(conflict.files, ["secret-plan.txt"]);
    assert.match(conflict.output, /CONFLICT \(content\)/);

    // An agent that leaves the markers does not get far.
    const lazy = await s.perform(
      "git diff --name-only HEAD; cat secret-plan.txt",
    );
    assert.match(
      lazy.said,
      /b\.txt\nsecret-plan\.txt\n<<<<<<< buildmoot\/session\nred\n=======\nblue\n>>>>>>> buildmoot\/task/,
    );
    const start = (await s.events()).findLast((e) => e.type === "run.started")!;
    assert.deepEqual(start.payload.conflicts, ["secret-plan.txt"]);
    const refused = await s.approve(lazy.job.id);
    assert.ok(refused.result === "checks");
    assert.match(refused.output, /still have the markers[^]*secret-plan\.txt/);

    const good = await s.perform(
      `for side in start session task; do git show buildmoot/$side:secret-plan.txt; done; printf 'red\\nblue\\n' > secret-plan.txt`,
    );
    const news = await s.patchOf(good.job.id, true);
    assert.match(news, /^-<<<<<<< [^]*^-=======[^]*^->>>>>>> /m);
    assert.doesNotMatch(news, /b\.txt/);
    assert.match(await s.patchOf(good.job.id), /b\.txt[^]*^ red\n\+blue$/m);
    assert.equal(await db.claimMerge(s.pool, "r1"), null); // a person has to look first
    const all = patchIn(await s.approve(good.job.id));
    assert.match(all, /^\+red\n\+blue$/m);
    assert.match(all, /b\/b\.txt[^]*b\/r\.txt/);

    // Someone who asks for something else gets the third version on top of that.
    await db.reviseWork(s.pool, s.by(), same!, "Also green, please");
    const third = await s.perform(
      "cat secret-plan.txt; echo NEEDS A PERSON: Which?",
    );
    assert.match(third.said, /red\nblue\n=======\ngreen/);
    assert.equal(third.end.asks, true);
  });

  test("a reviewer sees the work on top of the newest code, and cannot change it", async (t) => {
    const s = await setup(t);
    const [a, b] = await s.tasks("echo a > a.txt", "echo b > b.txt");
    await s.approve(a!);
    await db.requestReview(s.pool, s.by(), b!);
    const review = await s.perform(
      `cat a.txt; git diff HEAD; echo hack 2>&1 > b.txt || echo refused; echo '{"findings": [{"file": "./b.txt", "line": 1, "text": "Wrong"}]}' > /work/review.json`,
    );
    assert.match(review.said, /^a\n[^]*\+b\n[^]*refused/);
    const [finding] = review.end.findings!;
    assert.deepEqual(
      { ...finding, id: "" },
      {
        ...{ id: "", file: "b.txt", line: 1, text: "Wrong" },
      },
    );
    assert.equal(review.end.changes, null);
    assert.equal((await s.approve(b!)).result, "joined");

    // Work that does not fit yet can be reviewed as it is.
    const [c, d] = await s.tasks("echo c > a.txt", "echo d > a.txt");
    await s.approve(c!);
    await db.requestReview(s.pool, s.by(), d!);
    const other = await s.perform(
      `cat a.txt; echo '{"findings": []}' > /work/review.json`,
    );
    assert.equal(other.said, "d\n");
    assert.deepEqual(other.end.findings, []);
  });

  test("a check that breaks its sandbox, and a runner that stops, change nothing", async (t) => {
    const s = await setup(t, { checkCommand: "sleep 60" });
    const [a] = await s.tasks("echo a > a.txt");
    await db.approveWork(s.pool, s.by(), a!);
    const job = (await db.claimMerge(s.pool, "r1"))!;
    const stopping = new AbortController();
    setTimeout(() => stopping.abort(), 6000);
    const stopped = runMerge(job, { ...s.context, stop: stopping.signal });
    const slow = runMerge(job, { ...s.context, minutes: 0.1 });
    assert.equal(await stopped, null);
    const result = await slow;
    assert.ok(result?.result === "problem");
    assert.match(result.problem, /longer than/);
    await db.releaseMerge(s.pool, "r1", job);
    await s.change({ checkCommand: "true" });
    assert.equal((await s.combine()).result, "joined");
  });
});
