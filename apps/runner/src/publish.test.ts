import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import * as db from "@buildmoot/db";
import {
  addMember,
  addProject,
  createTestDatabase,
  joinWork,
} from "@buildmoot/db/testing";
import {
  createFakeGitHub,
  FAKE_APP,
  FAKE_REPOSITORIES,
  INSTALLATION,
} from "../../server/src/fake-github.ts";
import type { GitHubApp } from "./github.ts";
import { publish } from "./publish.ts";

const FIRST = `diff --git a/plan.txt b/plan.txt
new file mode 100755
--- /dev/null
+++ b/plan.txt
@@ -0,0 +1 @@
+one \r
diff --git a/secret-plan.txt b/secret-plan.txt
deleted file mode 100644
--- a/secret-plan.txt
+++ /dev/null
@@ -1 +0,0 @@
-Only invited people should read this.
`;
const SECOND = FIRST.replace("@@ -0,0 +1 @@\n", "@@ -0,0 +1,2 @@\n+zero\n");
const newFile = (name: string) =>
  `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+x\n`;

async function setup(t: TestContext) {
  const { pool, drop } = await createTestDatabase();
  const fake = createFakeGitHub("http://localhost:5173/auth/github/callback");
  t.after(async () => {
    fake.close();
    await drop();
  });
  fake.server.listen(0, "127.0.0.1");
  await once(fake.server, "listening");
  const url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
  const app: GitHubApp = {
    ...{ clientId: FAKE_APP.clientId, privateKey: fake.privateKey },
    ...{ url, apiUrl: url },
  };
  await db.migrate(pool);
  await pool.query("INSERT INTO runner (id) VALUES ('r1'), ('r2')");
  const ana = await addMember(pool, "Team", 1);
  const ben = await addMember(pool, "Team", 2);
  const projectId = await addProject(pool, ana.actor.id, ana.workspaceId, {
    ...{ githubId: FAKE_REPOSITORIES[0]!.id, installationId: INSTALLATION },
    ...{ fullName: "old/name", defaultBranch: "main" }, // renamed since
  });
  const sessionId = randomUUID();
  const by = (person: typeof ana) => ({
    ...{ sessionId, key: randomUUID(), actor: person.actor },
  });
  await db.createSession(pool, by(ana), ana.workspaceId, "Goal");

  let step = 0;
  /** A finished run with these changes. */
  const work = async (
    patch: string,
    commit = fake.commit,
    agentId?: string,
    task = "Do it",
  ) => {
    const { runId } = await db.startRun(
      ...([pool, by(ana), projectId, task, agentId] as const),
    );
    const job = (await db.claimRun(pool, "r1"))!;
    const started = { type: "run.started", payload: { commit } } as const;
    await db.recordProgress(pool, "r1", job, ++step, started);
    await db.finishRun(pool, "r1", job, ++step, {
      ...{ status: "done", problem: null, cost: 0, sandboxSeconds: 0 },
      changes: { files: 2, added: 1, removed: 1, patch: Buffer.from(patch) },
    });
    if (patch) await joinWork(pool, by(ana), runId, patch);
    return runId;
  };
  const link = `https://buildmoot.example/sessions/${sessionId}`;
  const approve = (runId: string, title = "Add the plan", person = ben) =>
    db.requestPullRequest(pool, by(person), runId, title, link);
  const read = async (step: string) => (await db.readStep(pool, step)).patch;
  const claim = async () => (await db.claimPublication(pool, "r1"))!;
  const finish = async (stop = new AbortController().signal) => {
    const job = await claim();
    const result = await publish(job, app, stop, read);
    await db.finishPublication(pool, "r1", job, result);
    return result;
  };
  const events = async () =>
    (await db.readEvents(pool, ana.actor.id, sessionId)).filter((e) =>
      e.type.startsWith("pull_request."),
    );
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", fake.bare, ...args], { encoding: "utf8" });
  const branch = `buildmoot/${sessionId.replaceAll("-", "").slice(0, 12)}`;
  const people = { ana, ben };
  return {
    ...{ pool, fake, app, people, by, projectId, work, approve, claim, read },
    ...{ finish, events, git, branch, link },
  };
}
const problemOf = (result: db.PublicationResult) =>
  "problem" in result ? result.problem : "";

test("approved changes become a pull request, and later ones are added to it", async (t) => {
  const s = await setup(t);
  const { fake, git, branch, link, pool } = s;
  await db.postMessage(pool, s.by(s.people.ana), "Looks good");
  const first = await s.work(FIRST);
  await s.approve(first);
  assert.deepEqual(await s.finish(), {
    ...{ number: 1, isNew: true, url: fake.pulls[0]!.html_url },
  });

  const [pull] = fake.pulls;
  assert.equal(pull!.title, "Add the plan");
  assert.equal(pull!.head.ref, branch);
  assert.equal(pull!.base.ref, "main");
  assert.ok(pull!.body.includes(link));
  assert.match(pull!.body, /Done by Claude, approved by user1\n/);
  assert.match(pull!.body, /Sent to GitHub by:\*\* user2\n/);
  assert.match(pull!.body, /Participants:\*\* user1, user2, Claude\n/);
  // GitHub has exactly what was approved, in one commit on top of where the code started.
  const diff = git("diff", "--no-renames", fake.commit, branch);
  assert.equal(diff.replaceAll(/^index .*\n/gm, ""), FIRST);
  assert.equal(git("rev-parse", `${branch}^`).trim(), fake.commit);
  const message = git("log", "-1", "--format=%an|%cn|%B", branch);
  assert.match(
    message,
    /^Buildmoot\|Buildmoot\|Do it\n\nDone by Claude, approved by user1/,
  );
  assert.equal(git("rev-parse", "main").trim(), fake.commit);

  // The credential could write to this repository only, and is of no use any more.
  const grants = [...fake.tokens.values()];
  assert.equal(grants.length, 1);
  assert.deepEqual(grants[0], {
    ...{ repositories: [FAKE_REPOSITORIES[0]!.id] },
    ...{ revoked: true, canWrite: true },
  });
  assert.deepEqual(
    (await s.events()).map((e) => [e.type, e.actor.type]),
    [
      ["pull_request.requested", "person"],
      ["pull_request.opened", "system"],
    ],
  );

  const second = await s.work(SECOND);
  await s.approve(second, "Start at zero", s.people.ana);
  const added = await s.finish();
  assert.ok("number" in added && added.number === 1 && !added.isNew);
  assert.equal(git("show", `${branch}:plan.txt`), "zero\none \r\n");
  assert.equal(git("rev-list", "--count", `main..${branch}`).trim(), "2");
  assert.equal(fake.pulls.length, 1);

  // Once it is closed, the next changes get a pull request of their own.
  fake.pulls[0]!.state = "closed";
  await s.approve(await s.work(FIRST));
  const next = await s.finish();
  assert.ok("number" in next && next.number === 2 && next.isNew);
  assert.equal(fake.pulls[1]!.head.ref, `${branch}-2`);
});

test("only the newest finished changes can be approved, once, and by someone in the workspace", async (t) => {
  const s = await setup(t);
  const { pool, people } = s;
  const old = await s.work(FIRST);
  const empty = await s.work("");
  await assert.rejects(s.approve(empty), /no finished changes/);
  await assert.rejects(s.approve(randomUUID()), db.RunNotFound);
  const { runId: waiting } = await db.startRun(
    ...([pool, s.by(people.ana), s.projectId, "More"] as const),
  );
  await assert.rejects(s.approve(waiting), /no finished changes/);
  await db.stopRun(pool, s.by(people.ana), waiting);

  const eve = await addMember(pool, "Other", 3);
  const newest = await s.work(SECOND);
  await assert.rejects(s.approve(newest, "x", eve), db.SessionNotFound);
  await assert.rejects(s.approve(old), /More work has joined/);

  // Two people press the button at the same moment.
  const both = await Promise.allSettled([
    s.approve(newest),
    s.approve(newest, "Other title", people.ana),
  ]);
  assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  const claims = await Promise.all(
    ["r1", "r2", "r1"].map((id) => db.claimPublication(pool, id)),
  );
  const [job, ...others] = claims.filter((c) => c !== null);
  assert.equal(others.length, 0);
  const result = { url: "https://x", number: 1, isNew: true };
  const owner = claims.indexOf(job!) === 1 ? "r2" : "r1";
  const other = owner === "r1" ? "r2" : "r1";
  await assert.rejects(
    db.finishPublication(pool, other, job!, result),
    db.PublicationEnded,
  );
  await db.finishPublication(pool, owner, job!, result);
  await db.finishPublication(pool, owner, job!, result); // did not hear back the first time
  assert.equal((await s.events()).length, 2);
  await assert.rejects(s.approve(newest), /already on GitHub/);
});

test("a crash at any point is repaired by trying again", async (t) => {
  const s = await setup(t);
  const { pool, fake, app, git, branch, read } = s;
  const signal = new AbortController().signal;
  const run = await s.work(FIRST);

  // The branch was pushed and the pull request opened, but the runner died before it could say so.
  await s.approve(run);
  await publish(await s.claim(), app, signal, read);
  await db.failAbandonedPublications(pool); // its runner is still there
  assert.equal((await s.events()).length, 1);
  await pool.query(
    "UPDATE runner SET last_seen_at = now() - interval '2 minutes'",
  );
  await Promise.all([1, 2].map(() => db.failAbandonedPublications(pool)));
  const failed = (await s.events()).at(-1)!;
  assert.ok(failed.type === "pull_request.failed");
  assert.match(failed.payload.problem, /try again/);
  await s.approve(run);
  const again = await s.finish();
  assert.ok("number" in again && again.number === 1);
  assert.equal(git("rev-list", "--count", `main..${branch}`).trim(), "1");

  // It died between the push and opening the pull request.
  const next = await s.work(SECOND);
  await s.approve(next);
  await publish(await s.claim(), app, signal, read);
  await pool.query("UPDATE publication SET status = 'failed'");
  fake.pulls.length = 0;
  await s.approve(next);
  const reopened = await s.finish();
  assert.ok("number" in reopened && reopened.isNew);
  assert.equal(git("rev-list", "--count", `main..${branch}`).trim(), "2");

  // A runner that is asked to stop says so.
  await s.approve(await s.work(FIRST));
  assert.match(problemOf(await s.finish(AbortSignal.abort())), /stopped/);

  // The repository is disconnected before a runner takes it.
  await s.approve(await s.work(FIRST));
  await db.disconnectProject(pool, s.people.ana.actor.id, s.projectId);
  assert.equal(await db.claimPublication(pool, "r1"), null);
  await db.failAbandonedPublications(pool);
  const last = (await s.events()).at(-1)!;
  assert.ok(last.type === "pull_request.failed");
  assert.match(last.payload.problem, /disconnected/);
});

test("what GitHub does not allow is explained, and nothing is overwritten", async (t) => {
  const s = await setup(t);
  const { fake, git, branch } = s;
  const attempt = async (patch: string) => {
    await s.approve(await s.work(patch));
    return problemOf(await s.finish());
  };
  fake.canWrite = false;
  assert.match(await attempt(FIRST), /needs read and write access/);
  fake.canWrite = true;
  fake.installed = false;
  assert.match(await attempt(FIRST), /can no longer reach/);
  fake.installed = true;
  const lost = await s.work(FIRST);
  const start = "UPDATE code_step SET commit_sha = $1 WHERE commit_sha = $2";
  const [real, gone] = [git("rev-parse", "main").trim(), "1".repeat(40)];
  await s.pool.query(start, [gone, real]);
  await s.approve(lost);
  assert.match(problemOf(await s.finish()), /no longer on GitHub/);
  await s.pool.query(start, [real, gone]);

  const workflow = newFile(".github/workflows/x.yml");
  assert.match(await attempt(workflow), /GitHub Actions workflow/);
  assert.equal(git("branch", "--list", "buildmoot/*"), "");
  assert.equal(fake.pulls.length, 0);

  assert.equal(await attempt(FIRST), "");
  // Someone adds a commit on GitHub.
  const env = { ...process.env, GIT_INDEX_FILE: `${fake.bare}/other` };
  const commit = execFileSync(
    "git",
    [
      ...["-C", fake.bare, "-c", "user.name=Eve", "-c", "user.email=e@e.e"],
      ...["commit-tree", `${branch}^{tree}`, "-p", branch, "-m", "Mine"],
    ],
    { env, encoding: "utf8" },
  ).trim();
  git("update-ref", `refs/heads/${branch}`, commit);
  git("update-server-info");
  assert.match(await attempt(SECOND), /Someone else has changed the branch/);
  assert.equal(git("rev-parse", branch).trim(), commit);
  assert.ok([...fake.tokens.values()].every((grant) => grant.revoked));
});

test("a patch cannot reach outside the repository", async (t) => {
  const s = await setup(t);
  for (const name of ["../../x", ".git/hooks/post-commit"]) {
    await s.approve(await s.work(newFile(name)));
    assert.match(problemOf(await s.finish()), /went wrong/);
  }
  assert.equal(s.git("branch", "--list", "buildmoot/*"), "");
});

test("a pull request names every agent whose work is in it", async (t) => {
  const s = await setup(t);
  const { workspaceId } = s.people.ana;
  const add = (name: string) =>
    db.addAgent(s.pool, workspaceId, {
      ...{ name, kind: "other", provider: "anthropic" },
    });
  await add("Idle");
  await s.work(FIRST);
  await s.approve(await s.work(FIRST, undefined, await add("Other")));
  await s.finish();
  const { body } = s.fake.pulls[0]!;
  assert.match(body, /\nClaude and Other made these changes/);
  assert.match(body, /Participants:\*\* user1, user2, Claude, Other\n/);
});

test("each approved task is one commit, and work that did not join is not on GitHub", async (t) => {
  const s = await setup(t);
  const { pool, fake, git, branch, link, by, people, projectId } = s;
  const other = await db.addAgent(pool, people.ana.workspaceId, {
    ...{ name: "Other", kind: "other", provider: "anthropic" },
  });
  const [a, b, c] = ["a.txt", "b.txt", "c.txt"].map(newFile);
  await s.work(a!, undefined, undefined, "Ask @someone | about *this*");
  const last = await s.work(a! + b!, undefined, other, "Second");
  // Finished, but nobody has approved it. Then approved, but its turn has not come.
  const { runId } = await db.startRun(pool, by(people.ana), projectId, "No");
  const job = (await db.claimRun(pool, "r1"))!;
  await db.recordProgress(pool, "r1", job, 100, {
    ...({ type: "run.started", payload: { commit: fake.commit } } as const),
  });
  await db.finishRun(pool, "r1", job, 101, {
    ...{ status: "done", problem: null, cost: 0, sandboxSeconds: 0 },
    changes: { files: 1, added: 1, removed: 0, patch: Buffer.from(c!) },
  });
  await assert.rejects(s.approve(runId), /Approve it first/);
  await db.approveWork(pool, by(people.ben), runId);
  await assert.rejects(s.approve(runId), /Approve it first/);
  await s.approve(last);
  assert.ok("number" in (await s.finish()));

  const log = () =>
    git("log", "--reverse", "--format=%s", `main..${branch}`)
      .trim()
      .split("\n");
  assert.deepEqual(log(), ["Ask @\u200bsomeone | about *this*", "Second"]);
  const files = (commit: string) =>
    git("ls-tree", "--name-only", commit).trim().split("\n");
  assert.ok(!files(`${branch}^`).includes("b.txt"));
  assert.ok(files(branch).includes("b.txt"));
  assert.ok(!files(branch).includes("c.txt"));
  const { body } = fake.pulls[0]!;
  assert.match(
    body,
    /1\. \[Ask @\u200bsomeone \\\| about \\\*this\\\*\]\(.*#tasks\/.*\)<br>Done by Claude, approved by user1\n2\. \[Second\].*Done by Other, approved by user1\n/,
  );
  assert.ok(body.includes(link));
  assert.ok(!body.includes("[No]"));

  // It joins later. What people wrote on GitHub stays, and so do the first commits.
  const before = git("rev-parse", branch).trim();
  fake.pulls[0]!.body = `Please read this first.\r\n${body}\r\nThanks!`;
  const merge = (await db.claimMerge(pool, "r1"))!;
  await db.finishMerge(pool, "r1", merge, {
    ...{ result: "joined", checked: true, commit: fake.commit },
    changes: {
      files: 3,
      added: 3,
      removed: 0,
      patch: Buffer.from(a! + b! + c!),
    },
  });
  await s.approve(runId);
  const added = await s.finish();
  assert.ok("number" in added && !added.isNew);
  assert.equal(git("rev-parse", `${branch}^`).trim(), before);
  assert.equal(log().length, 3);
  assert.ok(files(branch).includes("c.txt"));
  const now = fake.pulls[0]!.body;
  assert.match(now, /^Please read this first\.[^]*Thanks!$/);
  assert.match(now, /3\. \[No\].*approved by user2\n/);
  assert.equal(now.match(/Sent to GitHub by/g)!.length, 1);
});

test("tasks share a commit when a later one takes back a change to a workflow", async (t) => {
  const s = await setup(t);
  const { git, branch, fake } = s;
  const workflow = newFile(".github/workflows/x.yml");
  await s.work(newFile("a.txt"), undefined, undefined, "First");
  const bad = await s.work(
    ...([newFile("a.txt") + workflow, undefined, undefined, "Second"] as const),
  );
  await s.approve(bad);
  assert.match(problemOf(await s.finish()), /GitHub Actions workflow/);
  await s.approve(
    await s.work(
      ...([newFile("a.txt") + newFile("b.txt"), undefined] as const),
      ...([undefined, "Third"] as const),
    ),
  );
  assert.equal(problemOf(await s.finish()), "");
  const log = git("log", "--reverse", "--format=%s", `main..${branch}`);
  assert.equal(log, "First\nSecond\n");
  assert.match(git("log", "-1", "--format=%B", branch), /\nAlso: Third\n/);
  assert.match(fake.pulls[0]!.body, /3\. \[Third\]/);
});

test("a branch from before tasks had their own commits is continued", async (t) => {
  const s = await setup(t);
  const { git, branch, fake } = s;
  await s.work(newFile("a.txt"));
  await s.approve(await s.work(newFile("a.txt") + newFile("b.txt")));
  await s.finish();
  const who = ["-c", "user.name=Buildmoot"];
  const old = git(
    ...[...who, "-c", "user.email=noreply@buildmoot.invalid"],
    ...["commit-tree", `${branch}^{tree}`, "-p", "main", "-m", "Old way"],
  ).trim();
  git("update-ref", `refs/heads/${branch}`, old);
  git("update-server-info");
  fake.pulls[0]!.body = "Old text";
  const all = ["a.txt", "b.txt", "c.txt"].map(newFile).join("");
  await s.approve(await s.work(all, undefined, undefined, "New"));
  assert.equal(problemOf(await s.finish()), "");
  const log = git("log", "--reverse", "--format=%s", `main..${branch}`);
  assert.equal(log, "Old way\nNew\n");
  assert.match(fake.pulls[0]!.body, /^Old text\n\n<!--/);
});
