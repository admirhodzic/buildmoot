import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { SessionEvent } from "@buildmoot/shared";
import { followSession, type LiveState } from "./live.ts";

/** A connection that the test controls. */
class FakeSocket {
  onclose?: () => void;
  onmessage?: (message: { data: string }) => void;
  isClosed = false;
  after: number;
  constructor(after: number) {
    this.after = after;
  }
  close() {
    this.isClosed = true;
  }
  say(numbers: number[], more = false) {
    const events = numbers.map((seq) => ({ seq }) as SessionEvent);
    this.onmessage?.({
      data: JSON.stringify({ events, present: [], role: "editor", more }),
    });
  }
}

function setup(t: TestContext, mayRetry = async () => true) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sockets: FakeSocket[] = [];
  let state: LiveState | undefined;
  const session = followSession({
    connect: (after) => {
      sockets.push(new FakeSocket(after));
      return sockets.at(-1) as unknown as WebSocket;
    },
    onChange: (s) => (state = s),
    mayRetry,
  });
  return {
    sockets,
    session,
    state: () => state!,
    seen: () => state!.events.map((e) => e.seq),
    wait: (ms: number) => t.mock.timers.tick(ms),
  };
}

test("a lost connection asks for what came after the last event", (t) => {
  const { sockets, state, seen, wait } = setup(t);
  sockets[0]!.say([1, 2], true);
  assert.equal(state().isLoaded, false);
  sockets[0]!.say([3]);
  assert.equal(state().isLoaded, true);
  sockets[0]!.onclose!();
  assert.equal(state().isConnected, false);
  assert.deepEqual(seen(), [1, 2, 3]); // still there to read
  wait(1000);
  assert.equal(sockets[1]!.after, 3);
  sockets[0]!.say([4]); // the old connection no longer counts
  sockets[1]!.say([3, 4, 5]); // one of them is known already
  assert.deepEqual(seen(), [1, 2, 3, 4, 5]);
  assert.equal(state().isConnected, true);
});

test("a gap is never shown", (t) => {
  const { sockets, seen, wait } = setup(t);
  sockets[0]!.say([1, 2]);
  sockets[0]!.say([4, 5]);
  assert.deepEqual(seen(), [1, 2]);
  assert.equal(sockets[0]!.isClosed, true);
  wait(1000);
  assert.equal(sockets[1]!.after, 2);
  sockets[1]!.say([3, 4, 5]);
  assert.deepEqual(seen(), [1, 2, 3, 4, 5]);
});

test("a silent connection is given up, and one that speaks is kept", (t) => {
  const { sockets, wait } = setup(t);
  for (let i = 0; i < 10; i++) {
    sockets[0]!.say([]);
    wait(15_000);
  }
  assert.equal(sockets.length, 1);
  wait(20_000);
  assert.equal(sockets[0]!.isClosed, true);
  wait(1000);
  assert.equal(sockets.length, 2);
});

test("it tries less often while the backend is away, and at once when asked", (t) => {
  const { sockets, session, wait } = setup(t);
  for (let second = 0; second < 60; second++) {
    const last = sockets.at(-1)!;
    if (!last.isClosed) {
      last.isClosed = true;
      last.onclose!();
    }
    wait(1000);
  }
  assert.ok(sockets.length > 4 && sockets.length < 13, `${sockets.length}`);
  session.disconnect();
  const before = sockets.length;
  session.reconnect();
  session.reconnect(); // a second connection is not opened
  assert.equal(sockets.length - before, 1);
});

test("it stops when the session is not there, and when the page closes", async (t) => {
  const { sockets, session, wait } = setup(t, async () => false);
  sockets[0]!.onclose!();
  await Promise.resolve();
  await Promise.resolve();
  wait(60_000);
  session.reconnect();
  assert.equal(sockets.length, 1);

  const other = setup.call(null, {
    mock: { timers: { enable() {} } },
  } as never);
  other.session.stop();
  assert.equal(other.sockets[0]!.isClosed, true);
});
