import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import * as db from "@buildmoot/db";
import { addMember, createTestDatabase } from "@buildmoot/db/testing";
import { openText, placeOf, type TextState } from "../../web/src/livetext.ts";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";

const ORIGIN = "http://localhost:5173";

async function setup(t: TestContext) {
  const { pool, connect, drop } = await createTestDatabase();
  await db.migrate(pool);
  const app = createApp(connect(), loadConfig({}), () => {});
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const ends: (() => unknown)[] = [];
  t.after(async () => {
    for (const end of ends) end();
    await app.close();
    await drop();
  });
  const ana = await addMember(pool, "Team", 1);
  const ben = await addMember(pool, "Team", 2);
  const eve = await addMember(pool, "Other", 3);
  const sessionId = randomUUID();
  await db.createSession(
    ...([pool, { sessionId, key: "1", actor: ana.actor }] as const),
    ...([ana.workspaceId, "", true] as const),
  );
  const path = `/api/sessions/${sessionId}`;
  const send = (
    who: typeof ana,
    method: string,
    to: string,
    body?: Uint8Array | object,
  ) =>
    fetch(`http://127.0.0.1:${port}${path}${to}`, {
      method,
      headers: {
        cookie: `buildmoot=${who.token}`,
        ...(body && {
          "content-type":
            body instanceof Uint8Array
              ? "application/octet-stream"
              : "application/json",
        }),
      },
      body: body && (body instanceof Uint8Array ? body : JSON.stringify(body)),
    } as RequestInit);
  const add = async (name: string, content: string | Uint8Array) => {
    const query = new URLSearchParams({ key: randomUUID(), name });
    const bytes = Buffer.from(content as string);
    const r = await send(ana, "POST", `/files?${query}`, bytes);
    assert.equal(r.status, 200, await r.clone().text());
    return (await r.json()) as { fileId: string; version: number };
  };
  const socket = (who: typeof ana, fileId: string, after = 0) =>
    new WebSocket(
      `ws://127.0.0.1:${port}${path}/files/${fileId}/live?after=${after}`,
      {
        headers: { cookie: `buildmoot=${who.token}`, origin: ORIGIN },
      } as never,
    );
  /** Opens a text with the same code as the page. */
  const open = async (who: typeof ana, fileId: string) => {
    let state: TextState | undefined;
    const live = openText({
      connect: (after) => socket(who, fileId, after),
      save: async (update) => {
        const r = await send(who, "POST", `/files/${fileId}/updates`, update);
        if (!r.ok) throw new Error(String(r.status));
      },
      onChange: (s) => (state = s),
      onCursors: () => {},
      retryMs: 100,
      pauseMs: 20,
    });
    ends.push(live.close);
    await until(() => state?.isLoaded, "The text did not open");
    return { ...live, state: () => state!, read: () => live.text.toString() };
  };
  return { pool, app, ana, ben, eve, sessionId, send, add, open, socket };
}
async function until(what: () => unknown, message: string) {
  for (let i = 0; !(await what()); i++) {
    assert.ok(i < 400, message);
    await sleep(25);
  }
}

test("a file goes up and comes down again, and its page can do no harm", async (t) => {
  const { app, sessionId, ana, eve, add, send } = await setup(t);
  const bytes = new Uint8Array([0, 1, 2, 255]);
  const { fileId } = await add("my “report”.bin", bytes);
  const get = (id: string, query = "", who = ana) =>
    send(who, "GET", `/files/${id}/content${query}`);
  const down = await get(fileId);
  assert.deepEqual(new Uint8Array(await down.arrayBuffer()), bytes);
  assert.match(down.headers.get("content-disposition")!, /^attachment; /);

  const page = await add("page.html", "<script>alert(1)</script>");
  const shown = await get(page.fileId, "?show=true");
  assert.match(shown.headers.get("content-type")!, /^text\/html/);
  const policy = shown.headers.get("content-security-policy")!;
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /; sandbox$/);
  // Without being asked for, nothing is shown as a page.
  assert.match(
    (await get(page.fileId)).headers.get("content-disposition")!,
    /^attachment/,
  );
  // Only known kinds are shown at all.
  const odd = await add("odd.xhtml", "<script>alert(1)</script>");
  const type = (await get(odd.fileId, "?show=true")).headers;
  assert.equal(type.get("content-type"), "application/octet-stream");

  const empty = await add("empty.md", "");
  assert.equal(await (await get(empty.fileId)).text(), "");

  assert.equal((await get(fileId, "", eve)).status, 404);
  const query = `/files?key=1&name=x`;
  assert.equal((await send(eve, "POST", query, bytes)).status, 404);
  // Not over a real connection, because that can end before the answer is read.
  const refused = await app.inject({
    ...{ method: "POST", url: `/api/sessions/${sessionId}${query}` },
    headers: {
      ...{ cookie: `buildmoot=${ana.token}` },
      "content-type": "application/octet-stream",
    },
    payload: Buffer.alloc(10 * 1024 * 1024 + 1),
  });
  assert.equal(refused.statusCode, 422);
  assert.match(refused.body, /too large/);
  const wrong = await send(ana, "POST", `/files?key=2&name=..`, bytes);
  assert.equal(wrong.status, 409);
});

test("messages carry files, comments are kept, and an agent can work without a repository", async (t) => {
  const { pool, ana, add, send, sessionId } = await setup(t);
  const file = await add("plan.md", "One");
  const post = async (to: string, body: object) => {
    const r = await send(ana, "POST", to, { key: randomUUID(), ...body });
    assert.ok(r.ok, `${to}: ${await r.clone().text()}`);
  };
  await post("/messages", { text: "See this", files: [file] });
  const { fileId, version } = file;
  await post(`/files/${fileId}/comments`, {
    ...{ version, quote: "One", text: "Two is better" },
  });
  const events = async () => db.readEvents(pool, ana.actor.id, sessionId);
  const comment = (await events()).at(-1)!;
  assert.ok(comment.type === "file.commented");
  await post(`/file-comments/${comment.payload.commentId}/resolve`, {});
  await db.saveKey(
    ...([pool, db.createVault(Buffer.alloc(32).toString("base64"))!] as const),
    ...([ana.actor.id, ana.workspaceId, "anthropic", "key"] as const),
  );
  await post("/runs", { projectId: null, task: "Do it", files: [file] });
  const run = (await events()).findLast((e) => e.type === "run.requested")!;
  assert.ok(run.type === "run.requested" && !run.payload.repository);
  assert.deepEqual(run.payload.files, [file]);
  await post(`/files/${fileId}/remove`, {});
  const gone = await send(ana, "POST", `/files/${fileId}/keep`, { key: "k" });
  assert.equal(gone.status, 404);
});

test("two people write in one text, see each other, and lose nothing", async (t) => {
  const { pool, ana, ben, add, open, sessionId } = await setup(t);
  const { fileId } = await add("notes.md", "Hello world");
  const [a, b] = [await open(ana, fileId), await open(ben, fileId)];
  a.text.insert(0, "Dear all, ");
  b.text.insert(11, "!");
  await until(
    () => [a, b].every((x) => x.read() === "Dear all, Hello world!"),
    "They do not see the same",
  );
  await until(() => a.state().isSaved && b.state().isSaved, "Not saved");

  // Ben stays behind the "d" while Ana writes something before it.
  b.setCursor(21, 21);
  await until(() => a.others.size === 1, "Ana does not see Ben");
  a.text.insert(0, "> ");
  const [cursor] = a.others.values();
  assert.equal(cursor!.personId, ben.actor.id);
  assert.deepEqual(placeOf(a, cursor!.range), { anchor: 23, head: 23 });

  // Ben is offline for a while, and both go on.
  b.disconnect();
  a.text.insert(a.text.length, " Bye.");
  b.text.delete(0, 5);
  await until(() => a.read() === b.read(), "They did not come together");
  assert.match(a.read(), /all, Hello world! Bye\.$/);
  const final = a.read();
  a.close();
  b.close();
  const saved = async () =>
    (await db.readEvents(pool, ana.actor.id, sessionId)).filter(
      (e) => e.type === "file.saved",
    );
  await until(async () => (await saved()).length === 2, "No version was made");
  const last = (await saved())[1]!;
  assert.ok(last.type === "file.saved");
  assert.equal(last.payload.editors!.length, 2);
  const { content } = await db.readFile(
    ...([pool, ana.actor.id, sessionId, fileId, 2] as const),
  );
  assert.equal(String(content), final);
});

test("only people of the workspace hear what is typed", async (t) => {
  const { ana, eve, add, send, socket } = await setup(t);
  const { fileId } = await add("secret.md", "secret");
  const { fileId: binary } = await add("x.bin", new Uint8Array([0]));
  const closed = (s: WebSocket) =>
    new Promise<string>((resolve) => {
      let received = "";
      s.onmessage = ({ data }) => void (received += data);
      s.onclose = ({ code }) => resolve(`${code}${received}`);
    });
  assert.equal(await closed(socket(eve, fileId)), "4404");
  assert.equal(await closed(socket(ana, binary)), "4404");
  const update = new Uint8Array([0, 0]);
  const typed = await send(eve, "POST", `/files/${fileId}/updates`, update);
  assert.equal(typed.status, 404);
  const s = socket(ana, fileId);
  await new Promise((resolve) => (s.onmessage = resolve));
  s.send("nonsense");
  s.send(JSON.stringify({ client: "<b>", range: null }));
  await sleep(200);
  assert.equal(s.readyState, s.OPEN);
  s.close();
});
