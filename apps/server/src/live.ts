import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import {
  listPresent,
  markAbsent,
  markPresent,
  readEvents,
  SessionNotFound,
  watchSessions,
  type Pool,
} from "@buildmoot/db";
import type { LiveMessage, Me, reportError } from "@buildmoot/shared";

const PAGE = 500;

export interface Follower {
  socket: WebSocket;
  sessionId: string;
  /** The number of the last event that the browser has. */
  after: number;
  /** Asked again before anything is sent, so that signing out or being removed ends the connection. */
  whoIs: () => Promise<Me | null>;
}

/** Sends sessions to the browsers that have them open. */
export function createLive(
  pool: Pool,
  report: typeof reportError,
  /** Browsers hear something at least this often, or they take the connection for lost. */
  everyMs = 15_000,
) {
  const wakers = new Map<string, Set<() => void>>();
  /** Each open connection, with a promise that ends once its person is marked as gone. */
  const open = new Map<WebSocket, Promise<void>>();
  let stopWatching: (() => Promise<void>) | undefined;
  let closed = false;

  const wake = (sessionId: string | null) => {
    const sets = sessionId ? [wakers.get(sessionId)] : wakers.values();
    for (const set of sets) for (const waker of set ?? []) waker();
  };

  function follow({ socket, sessionId, after, whoIs }: Follower) {
    if (closed) return socket.terminate();
    const connectionId = randomUUID();
    let last = after;
    let due = false; // something may be new
    let renewal = true; // it is time to say that this person is still here
    let working: Promise<void> | undefined;
    let answered = true;

    const send = (message: LiveMessage) =>
      new Promise<void>((resolve) =>
        // Waits until it is written, so that a slow browser is not sent more than it can take.
        socket.send(JSON.stringify(message), () => resolve()),
      );
    const work = async () => {
      while (due && socket.readyState === socket.OPEN) {
        due = false;
        const me = await whoIs();
        if (!me) return socket.close(4401);
        if (renewal) await markPresent(pool, me.id, sessionId, connectionId);
        renewal = false;
        const events = await readEvents(pool, me.id, sessionId, last, PAGE);
        const present = await listPresent(pool, sessionId);
        last = events.at(-1)?.seq ?? last;
        const more = events.length === PAGE;
        due ||= more;
        await send({ events, present, more });
      }
    };
    const refresh = () => {
      due = true;
      working ??= work()
        .catch((error: unknown) => {
          if (error instanceof SessionNotFound) return socket.close(4404);
          if (!closed) report("server", error, { route: "live" });
          socket.close(1011);
        })
        .finally(() => {
          working = undefined;
          if (due && socket.readyState === socket.OPEN) refresh();
        });
    };

    const timer = setInterval(() => {
      if (!answered) return socket.terminate();
      answered = false;
      socket.ping();
      renewal = true;
      refresh();
    }, everyMs);
    socket.on("pong", () => (answered = true));
    socket.on("error", () => {}); // "close" comes next
    const set = wakers.get(sessionId) ?? new Set();
    wakers.set(sessionId, set.add(refresh));
    const { promise: gone, resolve: setGone } = Promise.withResolvers<void>();
    open.set(socket, gone);
    socket.on("close", () => {
      clearInterval(timer);
      set.delete(refresh);
      if (!set.size && wakers.get(sessionId) === set) wakers.delete(sessionId);
      void Promise.resolve(working)
        .then(() => markAbsent(pool, connectionId))
        .catch(() => {}) // it runs out by itself
        .then(() => {
          open.delete(socket);
          setGone();
        });
    });
    stopWatching ??= watchSessions(pool, wake, (error) =>
      report("server", error, { route: "live" }),
    );
    refresh();
  }

  return {
    follow,
    /** Ends every connection. The browsers then look for a backend that still runs. */
    async close() {
      closed = true;
      for (const socket of open.keys()) socket.terminate();
      await Promise.all(open.values());
      await stopWatching?.();
    },
  };
}
