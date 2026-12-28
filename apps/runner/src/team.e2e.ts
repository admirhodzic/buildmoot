// Real Claude and real Codex work on the same code, review each other and resolve a conflict. Costs up
// to about a dollar. Needs ANTHROPIC_API_KEY, OPENAI_API_KEY and what sandbox.e2e.ts needs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { describe, test, type TestContext } from "node:test";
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
import type { AgentAdapter, AgentEvent } from "./agent.ts";
import { agentKinds, type AgentKind } from "./agents.ts";
import { sandboxesOf } from "./sandboxes.ts";
import { runMerge } from "./merge.ts";
import { runAgent } from "./run.ts";

const { createSandbox } = await sandboxesOf(process.env);

const { ANTHROPIC_API_KEY, OPENAI_API_KEY } = process.env;
assert.ok(ANTHROPIC_API_KEY && OPENAI_API_KEY, "Set both keys");

/** Writes files without any model, to begin with code that is known. */
const scripted = (script: string): AgentKind => ({
  model: "none",
  start: (sandbox, { cwd }): AgentAdapter => ({
    start: async () => {},
    send: async () => {},
    isWorking: () => false,
    interrupt() {},
    async *events(): AsyncGenerator<AgentEvent> {
      await sandbox.exec(script, { cwd });
      yield { type: "done", reason: "finished" };
    },
  }),
});

async function setup(t: TestContext) {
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
  const keys = { anthropic: ANTHROPIC_API_KEY!, openai: OPENAI_API_KEY! };
  for (const [provider, key] of Object.entries(keys))
    await db.saveKey(pool, testVault, actor.id, workspaceId, provider, key);
  await db.setRunLimit(pool, actor.id, workspaceId, 500_000);
  await db.changeProject(pool, actor.id, projectId, {
    ...{
      setupCommand: "",
      checkCommand: "node --test",
      autoReview: false,
      instructions: "",
    },
  });
  const [claude, codex] = await db.listAgents(pool, actor.id, workspaceId);
  const sessionId = randomUUID();
  const by = () => ({ sessionId, key: randomUUID(), actor });
  await db.createSession(pool, by(), workspaceId, "Fees for late books");
  const real = agentKinds({});
  const events = () => db.readEvents(pool, actor.id, sessionId, 0, 5000);
  /** Lets the agent work on the run that waits. */
  const perform = async (kinds: Record<string, AgentKind> = real) => {
    const job = (await db.claimRun(pool, "r1"))!;
    assert.ok(job, "nothing waits");
    await runAgent(job, {
      ...{ pool, runnerId: "r1", vault: testVault, minutes: 4 },
      app: {
        clientId: FAKE_APP.clientId,
        privateKey: fake.privateKey,
        ...{ url, apiUrl: url },
      },
      ...{ allow: [], stop: new AbortController().signal, kinds },
      urlOf: (p) => `https://api.${p}.com`,
      createSandbox,
    });
    const all = await events();
    const end = all.find(
      (e) => e.type === "run.finished" && e.payload.runId === job.id,
    )!.payload as Extract<(typeof all)[0], { type: "run.finished" }>["payload"];
    const mine = all.filter(
      (e) => "runId" in e.payload && e.payload.runId === job.id,
    );
    const from = mine.findLastIndex((e) => e.type === "run.tool") + 1;
    const said = mine
      .slice(from)
      .map((e) => (e.type === "run.text" ? e.payload.text : ""))
      .join("");
    t.diagnostic(
      `${job.agent.name}: ${end.status}, $${(end.cost ?? 0) / 1e6}, ${end.problem ?? said}`,
    );
    assert.equal(end.status, "done", end.problem ?? "");
    return { job, end, said };
  };
  const ask = (task: string, agentId = claude!.id) =>
    db.startRun(pool, by(), projectId, task, agentId);
  const approve = async (runId: string) => {
    await db.approveWork(pool, by(), runId);
    const job = (await db.claimMerge(pool, "r1"))!;
    const result = (await runMerge(job, {
      ...{ pool, allow: [], minutes: 2, stop: new AbortController().signal },
      app: {
        clientId: FAKE_APP.clientId,
        privateKey: fake.privateKey,
        ...{ url, apiUrl: url },
      },
      createSandbox,
    }))!;
    await db.finishMerge(pool, "r1", job, result);
    return result;
  };
  /** Finished work that is exactly this. */
  const write = async (task: string, script: string) => {
    await ask(task);
    const kinds = { claude: scripted(script) };
    return (await perform(kinds)).job;
  };
  const patchOf = async (runId: string, onlySince = false) =>
    String(
      await db.readChanges(
        ...([pool, actor.id, sessionId, runId, onlySince] as const),
      ),
    );
  return {
    ...{ pool, by, ask, perform, approve, write, patchOf, events },
    ...{ claude: claude!, codex: codex! },
  };
}

describe("team", { concurrency: 2 }, () => {
  test("a conflict between a Claude task and a Codex task is resolved, and joins only after approval", async (t) => {
    const s = await setup(t);
    const start = await s.write(
      "Add a fee for late books",
      `printf '{"type":"module"}' > package.json
       echo 'export const fee = (days) => days * 10;' > fee.js
       printf 'import test from "node:test";\\nimport assert from "node:assert";\\nimport { fee } from "./fee.js";\\ntest("10 cents a day", () => assert.equal(fee(3), 30));\\n' > fee.test.js`,
    );
    assert.equal((await s.approve(start.id)).result, "joined");

    await s.ask(
      "Change the function in fee.js so that a fee is never more than 500 cents. Add a test for that in a new file cap.test.js. Leave all other files as they are.",
    );
    await s.ask(
      "Change the function in fee.js so that the first 2 days are free: fee(2) is 0 and fee(3) is 10. Correct the test in fee.test.js for that and add one. Leave all other files as they are.",
      s.codex.id,
    );
    const claudes = await s.perform();
    const codexs = await s.perform();
    assert.equal(codexs.job.agent.name, "Codex");
    assert.equal((await s.approve(claudes.job.id)).result, "joined");
    const conflict = await s.approve(codexs.job.id);
    assert.ok(conflict.result === "conflict", conflict.result);
    assert.ok(conflict.files.includes("fee.js"));

    let resolved = await s.perform();
    if (resolved.end.asks) {
      // The tests of the two tasks can contradict each other for some days. Then a person decides.
      const answer =
        "Both rules hold: the first 2 days are free, every later day costs 10 cents, and the result is never more than 500 cents. Correct any test that says otherwise.";
      await db.reviseWork(s.pool, s.by(), resolved.job.id, answer);
      resolved = await s.perform();
    }
    assert.equal(resolved.job.agent.name, "Codex"); // the later task's agent
    const news = await s.patchOf(resolved.job.id, true);
    t.diagnostic(news);
    assert.match(news, /^-<<<<<<< /m);
    assert.equal(await db.claimMerge(s.pool, "r1"), null);
    const joined = await s.approve(resolved.job.id);
    assert.ok(joined.result === "joined" && joined.checked);

    // Both rules hold in the code that everyone gets.
    const check = await s.write(
      "Check it",
      `node --input-type=module -e 'import { fee } from "./fee.js"; console.log([2, 3, 52, 500].map(fee).join())' > result.txt`,
    );
    assert.match(await s.patchOf(check.id), /^\+0,10,500,500$/m);
  });

  test("an agent of the other vendor finds a planted bug, and the task's agent fixes it", async (t) => {
    const s = await setup(t);
    // The last page is missing unless it is full, and no test notices.
    const bug = await s.write(
      "Add pages.js with a function pages(items, size) that splits a list into pages of `size` items. `size` is always a whole number above 0, so it needs no check. The last page can be shorter. Done when every item is on exactly one page, and there is a test.",
      `sed -i 's/"private"/"type": "module", "private"/' package.json
       printf 'export function pages(items, size) {\\n  const result = [];\\n  for (let i = 0; i + size <= items.length; i += size)\\n    result.push(items.slice(i, i + size));\\n  return result;\\n}\\n' > pages.js
       printf 'import test from "node:test";\\nimport assert from "node:assert";\\nimport { pages } from "./pages.js";\\ntest("splits a list", () => assert.deepEqual(pages([1, 2, 3, 4], 2), [[1, 2], [3, 4]]));\\n' > pages.test.js`,
    );
    await db.requestReview(s.pool, s.by(), bug.id);
    const review = await s.perform();
    assert.equal(review.job.agent.name, "Codex");
    const findings = review.end.findings!;
    t.diagnostic(JSON.stringify(findings, null, 1));
    const found = findings.find((f) => f.file === "pages.js")!;
    assert.ok(found && found.line! >= 1 && found.line! <= 7);
    assert.equal(await db.claimMerge(s.pool, "r1"), null);

    await db.reviseWork(s.pool, s.by(), bug.id, "", [found.id]);
    const fix = await s.perform();
    assert.equal(fix.job.agent.name, "Claude");
    t.diagnostic(await s.patchOf(fix.job.id, true));

    await db.requestReview(s.pool, s.by(), fix.job.id);
    const again = await s.perform();
    t.diagnostic(JSON.stringify(again.end.findings));
    assert.ok(!again.end.findings!.some((f) => f.file === "pages.js"));
    assert.equal(await db.claimMerge(s.pool, "r1"), null); // still a person's decision
    assert.equal((await s.approve(fix.job.id)).result, "joined");
    const check = await s.write(
      "Check it",
      `node --input-type=module -e 'import { pages } from "./pages.js"; console.log(JSON.stringify([pages([1, 2, 3], 2), pages([], 2)]))' > result.txt`,
    );
    assert.match(await s.patchOf(check.id), /^\+\[\[\[1,2\],\[3\]\],\[\]\]$/m);
  });
});
