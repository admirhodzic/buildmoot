import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { EventType } from "@buildmoot/shared";
import * as Y from "yjs";
import * as db from "./index.ts";
import {
  addMember,
  addProject,
  createTestDatabase,
  testVault,
} from "./testing.ts";

async function setup(t: TestContext) {
  const { pool, drop } = await createTestDatabase();
  t.after(drop);
  await db.migrate(pool);
  const { actor, workspaceId } = await addMember(pool, "Team", 1);
  const { actor: other } = await addMember(pool, "Team", 2);
  const { actor: stranger } = await addMember(pool, "Elsewhere", 3);
  await db.saveKey(
    ...([pool, testVault, actor.id, workspaceId, "anthropic", "key"] as const),
  );
  const newSession = async () => {
    const sessionId = randomUUID();
    const as = (who = actor) => ({ sessionId, key: randomUUID(), actor: who });
    await db.createSession(pool, as(), workspaceId, "", true);
    return { sessionId, as };
  };
  const session = await newSession();
  const { sessionId, as } = session;
  await pool.query("INSERT INTO runner (id) VALUES ('r1')");
  return {
    ...{ pool, actor, other, stranger, workspaceId, ...session, newSession },
    add: (name: string, content: string | Buffer, isAttached = false) =>
      db.addFile(pool, as(), name, Buffer.from(content), isAttached),
    read: async (fileId: string, version?: number) => {
      const { id } = actor;
      const file = await db.readFile(pool, id, sessionId, fileId, version);
      return String(file.content);
    },
    events: async <T extends EventType>(type: T) =>
      (await db.readEvents(pool, actor.id, sessionId)).flatMap((e) =>
        e.type === type ? [e as Extract<typeof e, { type: T }>] : [],
      ),
    /** What a browser has open: types something and gives the update for it. */
    open: async (fileId: string) => {
      const doc = new Y.Doc();
      const { updates } = await db.readTyped(
        ...([pool, actor.id, sessionId, fileId, 0] as const),
      );
      for (const update of updates) Y.applyUpdate(doc, update);
      const text = doc.getText("text");
      const type = (change: (t: Y.Text) => void) => {
        const before = Y.encodeStateVector(doc);
        change(text);
        return Buffer.from(Y.encodeStateAsUpdate(doc, before));
      };
      return { doc, text, type };
    },
  };
}

test("files have versions, and a taken name gets a number", async (t) => {
  const { pool, as, add, read, events } = await setup(t);
  const request = as();
  const save = () =>
    db.addFile(pool, request, "plan.md", Buffer.from("a\r\nb"));
  const [first, again] = [await save(), await save()];
  assert.deepEqual(first, again); // the answer was lost the first time
  const second = await add("Plan.md", "other");
  const binary = await add("x.bin", Buffer.from([0, 255]));
  assert.deepEqual(
    (await events("file.saved")).map(({ payload: p }) => [
      ...[p.name, p.version, p.isText],
    ]),
    [
      ["plan.md", 1, true],
      ["Plan 2.md", 1, true],
      ["x.bin", 1, false],
    ],
  );
  assert.equal(await read(first.fileId), "a\nb");
  const replace = (fileId: string, content: string | Buffer) =>
    db.replaceFile(pool, as(), fileId, Buffer.from(content));
  assert.equal((await replace(first.fileId, "a\nc")).version, 2);
  assert.equal((await replace(first.fileId, "a\nc")).version, 2); // nothing new
  assert.equal((await replace(binary.fileId, Buffer.from([7]))).version, 2);
  await assert.rejects(
    replace(first.fileId, Buffer.from([0, 1])),
    db.FileProblem,
  );
  const restored = await db.restoreFile(pool, as(), first.fileId, 1);
  assert.equal(restored.version, 3);
  assert.equal(await read(first.fileId), "a\nb");
  assert.equal(await read(first.fileId, 2), "a\nc");
  assert.equal((await events("file.saved")).at(-1)!.payload.restores, 1);

  await db.removeFile(pool, as(), second.fileId);
  await assert.rejects(replace(second.fileId, "x"), db.FileNotFound);
  await add("Plan 2.md", "the name is free again");
  await assert.rejects(add("../x", "x"), db.FileProblem);
  await assert.rejects(
    add("big", Buffer.alloc(10 * 1024 * 1024 + 1)),
    db.FileProblem,
  );
});

test("several people type in one text, and versions say who", async (t) => {
  const { pool, actor, other, as, add, read, open, events, ...rest } =
    await setup(t);
  const { sessionId } = rest;
  const { fileId } = await add("notes.md", "Hello world");
  const [a, b] = [await open(fileId), await open(fileId)];
  const type = (who: string, update: Buffer) =>
    db.typeInFile(pool, who, sessionId, fileId, update);
  const first = a.type((text) => text.insert(0, "Dear all, "));
  await Promise.all([
    type(actor.id, first),
    type(
      other.id,
      b.type((text) => text.insert(11, "!")),
    ),
  ]);
  await type(actor.id, first); // sent twice
  assert.equal(await read(fileId), "Dear all, Hello world!");
  assert.equal((await events("file.saved")).length, 1);
  const all = await db.readTyped(pool, actor.id, sessionId, fileId, 1);
  assert.deepEqual([all.last, all.updates.length], [2, 1]);

  await db.keepFile(pool, as(), fileId);
  await db.keepFile(pool, as(), fileId); // nothing new
  const [, kept, ...more] = await events("file.saved");
  assert.equal(more.length, 0);
  assert.deepEqual(
    [...kept!.payload.editors!].sort(),
    [actor.id, other.id].sort(),
  );

  // Something before this one is missing, or it is damaged.
  const { type: next } = await open(fileId);
  next((text) => text.insert(0, "x"));
  await assert.rejects(
    type(
      actor.id,
      next((text) => text.insert(0, "y")),
    ),
    db.FileProblem,
  );
  await assert.rejects(type(actor.id, Buffer.from("junk")), db.FileProblem);
  const c = await open(fileId);
  await assert.rejects(
    type(
      actor.id,
      c.type((text) => text.insert(0, "x".repeat(600_000))),
    ),
    db.FileProblem,
  );
  assert.equal(await read(fileId), "Dear all, Hello world!");
});

test("nobody outside the workspace gets at files", async (t) => {
  const { pool, stranger, sessionId, add, as, newSession } = await setup(t);
  const file = await add("secret.md", "secret");
  const { fileId } = file;
  const args = [pool, stranger.id, sessionId, fileId] as const;
  await assert.rejects(db.readFile(...args), db.FileNotFound);
  await assert.rejects(db.readTyped(...args, 0), db.FileNotFound);
  await assert.rejects(
    db.typeInFile(...args, Buffer.from([0, 0])),
    db.FileNotFound,
  );
  await assert.rejects(
    db.replaceFile(pool, as(stranger), fileId, Buffer.from("x")),
  );
  // A file of another session cannot be named in this one.
  const there = await newSession();
  const text = "Look";
  await assert.rejects(
    db.postMessage(pool, there.as(), text, [file]),
    db.FileNotFound,
  );
  await assert.rejects(
    db.removeFile(pool, there.as(), fileId),
    db.FileNotFound,
  );
});

test("people comment on a version and resolve that once", async (t) => {
  const { pool, as, add, other, events } = await setup(t);
  const file = await add("plan.md", "One two");
  const { commentId } = await db.commentOnFile(
    ...([pool, as(), file, "two", "Why two?"] as const),
  );
  const resolve = () => db.resolveComment(pool, as(other), commentId);
  await Promise.all([resolve(), resolve()]);
  assert.equal((await events("file.comment_resolved")).length, 1);
  assert.equal((await events("file.commented"))[0]!.payload.quote, "two");
  await assert.rejects(
    db.commentOnFile(pool, as(), { ...file, version: 9 }, "", "x"),
    db.FileNotFound,
  );
});

test("work without a repository starts, saves files, and can be retried and improved", async (t) => {
  const { pool, actor, as, add, read, open, events, ...rest } = await setup(t);
  const { sessionId } = rest;
  const plan = await add("plan.md", "One.\n\nTwo.\n", true);
  await db.startRun(pool, as(), null, "Improve it", null, [plan]);
  const first = (await db.claimRun(pool, "r1"))!;
  assert.deepEqual([first.withoutRepository, first.files], [true, ["plan.md"]]);

  // Someone types before the agent gets the files, and after that.
  const page = await open(plan.fileId);
  const type = (change: (t: Y.Text) => void) =>
    db.typeInFile(
      ...([pool, actor.id, sessionId, plan.fileId] as const),
      page.type(change),
    );
  await type((text) => text.insert(0, "Zero. "));
  const [given] = await db.takeFiles(pool, first);
  assert.equal(String(given!.content), "Zero. One.\n\nTwo.\n");
  await type((text) => text.insert(text.length, "Three.\n"));
  const base = { fileId: given!.fileId, version: given!.version };
  const files = [
    {
      ...{ name: "plan.md", base },
      content: Buffer.from("Zero. 1.\n\nTwo.\n"),
    },
    { name: "new/report.md", content: Buffer.from("New") },
    { name: "bad:name", content: Buffer.from("x") },
  ];
  const end = {
    status: "done",
    ...{ problem: null, cost: 1, sandboxSeconds: 1, changes: null },
  } as const;
  await db.finishRun(pool, "r1", first, 1, { ...end, files });
  assert.equal(await read(plan.fileId), "Zero. 1.\n\nTwo.\nThree.\n");
  const finished = (await events("run.finished")).at(-1)!.payload;
  assert.deepEqual(
    finished.unsaved?.map((u) => u.name),
    ["bad:name"],
  );
  const made = (await events("file.saved")).filter((e) => e.payload.runId);
  assert.deepEqual(
    made.map((e) => [e.payload.name, e.actor.type]),
    [
      ["plan.md", "agent"],
      ["new/report.md", "agent"],
    ],
  );
  assert.equal(await db.claimMerge(pool, "r1"), null);

  await db.startRun(pool, as(), null, "Again", null, [plan]);
  const second = (await db.claimRun(pool, "r1"))!;
  await db.finishRun(pool, "r1", second, 1, { ...end, status: "failed" });
  await db.retryRun(pool, as(), second.id);
  const third = (await db.claimRun(pool, "r1"))!;
  assert.deepEqual([third.withoutRepository, third.files], [true, ["plan.md"]]);
});

test("work whose repository was disconnected does not go on without one", async (t) => {
  const { pool, actor, workspaceId, as, events } = await setup(t);
  const projectId = await addProject(pool, actor.id, workspaceId);
  await db.startRun(pool, as(), projectId, "Code");
  await pool.query("DELETE FROM project WHERE id = $1", [projectId]);
  const job = await db.claimRun(pool, "r1");
  assert.ok(!job?.withoutRepository);
  assert.equal((await events("run.requested")).length, 1);
});
