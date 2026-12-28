import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { connect, createServer, type AddressInfo } from "node:net";
import { buffer } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { join, Link, type Channel } from "../../../sandbox/relay/link.mjs";

/** Both ends of a link with a real WebSocket between them, which can be cut at any time. */
async function setup(
  t: TestContext,
  onOpen: (channel: Channel, value: unknown) => void,
) {
  const near = new Link(2, () => assert.fail("nothing is opened from there"));
  const far = new Link(1, onOpen);
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  server.on("connection", (socket, request) => {
    socket.send(String(far.received));
    far.attach(socket, Number(request.url!.slice(1)));
  });
  const { port } = server.address() as AddressInfo;
  const open = (received: number) =>
    new WebSocket(`ws://127.0.0.1:${port}/${received}`);
  let current: WebSocket;
  const attach = () => near.follow((current = open(near.received)));
  t.after(() => {
    for (const link of [near, far]) link.fail(new Error("The test is over"));
    server.close();
  });
  return { near, far, open, attach, cut: () => current.terminate() };
}

test("streams arrive complete and in order although the connection keeps breaking", async (t) => {
  const { near, far, attach, cut } = await setup(t, (channel, value) => {
    channel.note({ got: value });
    channel.pipe(channel);
  });
  await attach();
  let cuts = 0;
  let isOver = false;
  t.after(() => (isOver = true));
  near.on("detached", async () => {
    // It can also break while it opens.
    for (let isBack = false; !isBack && !isOver;)
      isBack = await attach().then(
        () => true,
        () => false,
      );
  });
  const cutting = setInterval(() => (cuts++, cut()), 30);
  t.after(() => clearInterval(cutting));
  await Promise.all(
    Array.from({ length: 12 }, async (_, i) => {
      const content = randomBytes(i * 400_000);
      const channel = near.open({ number: i });
      const note = once(channel, "note");
      channel.end(content);
      const back = await buffer(channel);
      assert.ok(back.equals(content), `stream ${i}`);
      assert.deepEqual((await note)[0], { got: { number: i } });
      await sleep(i * 20);
    }),
  );
  assert.ok(cuts > 3, String(cuts));
  assert.ok(far.received > 0);
});

test("a stream that nobody reads does not fill the memory, and does not block others", async (t) => {
  const channels: Channel[] = [];
  const { near, attach } = await setup(t, (channel) => channels.push(channel));
  await attach();
  const slow = near.open();
  let sent = 0;
  const part = randomBytes(100_000);
  const send = () => {
    while (sent < 5e6) {
      sent += part.length;
      if (!slow.write(part)) return void slow.once("drain", send);
    }
    slow.end();
  };
  send();
  const other = near.open();
  other.end("hello");
  await sleep(200);
  assert.ok(sent < 1e6, String(sent));
  assert.equal(String(await buffer(channels[1]!)), "hello");
  assert.equal((await buffer(channels[0]!)).length, 5e6);
});

test("when one end closes a stream or fails, the other end hears of it", async (t) => {
  const { near, attach } = await setup(t, (channel) => channel.destroy());
  await attach();
  await once(near.open(), "close");
  const waiting = near.open();
  near.fail(new Error("gone"));
  await once(waiting, "close");
  assert.ok(near.open().destroyed);
});

test("an end that breaks the rules loses its link", async (t) => {
  const [OPEN, DATA] = [1, 2];
  const message = (type: number, id: number, data: Buffer) => {
    const head = Buffer.alloc(5);
    head[0] = type;
    head.writeUInt32BE(id, 1);
    return Buffer.concat([head, data]);
  };
  const start = message(OPEN, 2, Buffer.from("null"));
  const part = message(DATA, 2, randomBytes(60_000));
  for (const messages of [
    ["text"],
    [message(OPEN, 1, Buffer.from("null"))], // a number that belongs to the other end
    [start, start],
    [message(OPEN, 2, Buffer.from("{"))],
    [Buffer.of(1)],
    [start, ...Array<Buffer>(10).fill(part)], // more than anyone allowed
    [message(0, 99, Buffer.alloc(0))], // has messages that were never sent
  ]) {
    const { far, open } = await setup(t, () => {});
    const failed = once(far, "failed");
    const socket = open(0);
    await once(socket, "open");
    for (const one of messages) socket.send(one);
    await failed;
  }
  // Only so many streams can be open. More are refused, and the link goes on.
  let opened = 0;
  const { near, attach } = await setup(t, () => void opened++);
  await attach();
  const all = Array.from({ length: 130 }, () => near.open());
  await Promise.all(all.slice(128).map((channel) => once(channel, "close")));
  assert.equal(opened, 128);
  assert.ok(!all[0]!.destroyed);
});

test("a connection gets everything, also when the server closes at once", async (t) => {
  const content = randomBytes(3_000_000);
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.resume().on("end", () => socket.end(content));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const { near, attach } = await setup(t, (channel) =>
    join(connect({ port, host: "127.0.0.1", allowHalfOpen: true }), channel),
  );
  await attach();
  const entrance = createServer({ allowHalfOpen: true }, (socket) =>
    join(socket, near.open()),
  ).listen(0, "127.0.0.1");
  await once(entrance, "listening");
  t.after(() => (server.close(), entrance.close()));
  const client = connect({
    ...{ port: (entrance.address() as AddressInfo).port, host: "127.0.0.1" },
    allowHalfOpen: true,
  });
  client.end("please");
  assert.ok((await buffer(client)).equals(content));
  // One that breaks is closed on this side too.
  server.removeAllListeners("connection");
  server.on("connection", (socket) => socket.destroy());
  const broken = connect((entrance.address() as AddressInfo).port, "127.0.0.1");
  broken.on("error", () => {}).resume();
  await once(broken, "close");
});
