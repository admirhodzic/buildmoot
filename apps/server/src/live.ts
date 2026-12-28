import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import {
  FileNotFound,
  keepFile,
  listPresent,
  markAbsent,
  markPresent,
  readEvents,
  readTyped,
  roleIn,
  sendCursor,
  SessionNotFound,
  watchSessions,
  type FileNews,
  type Pool,
} from "@buildmoot/db";
import type {
  Cursor,
  FileMessage,
  LiveMessage,
  Me,
  reportError,
} from "@buildmoot/shared";

const PAGE = 500;

export interface Follower {
  socket: WebSocket;
  sessionId: string;
  /** The number of the last event that the browser has. For a file, that of the last update. */
  after: number;
  /** Asked again before anything is sent, so that signing out or being removed ends the connection. */
  whoIs: () => Promise<Me | null>;
}

interface Connection {
  socket: WebSocket;
  /** Sends what is new, and says whether there is more. `isDue` if this person has to be renewed. */
  look: (me: Me, isDue: boolean) => Promise<boolean>;
  whoIs: Follower["whoIs"];
  /** Runs once the connection is over and nothing is sent any more. */
  leave: () => Promise<void>;
}
interface OpenFile {
  refresh: () => void;
  onCursor: (cursor: Cursor) => void;
}
/** How long someone may be gone before what they typed becomes a version. */
const PAUSE = 5000;

/** Sends sessions, and the texts in them, to the browsers that have them open. */
export function createLive(
  pool: Pool,
  report: typeof reportError,
  /** Browsers hear something at least this often, or they take the connection for lost. */
  everyMs = 15_000,
) {
  const wakers = new Map<string, Set<() => void>>();
  const files = new Map<string, Set<OpenFile>>();
  /** Each open connection, with a promise that ends once its person is marked as gone. */
  const open = new Map<WebSocket, Promise<void>>();
  let stopWatching: (() => Promise<void>) | undefined;
  let closed = false;

  const wake = (sessionId: string | null) => {
    const sets = sessionId ? [wakers.get(sessionId)] : wakers.values();
    for (const set of sets) for (const waker of set ?? []) waker();
  };
  const onFile = (news: FileNews | null) => {
    const sets = news ? [files.get(news.fileId)] : files.values();
    for (const set of sets)
      for (const file of set ?? [])
        if (news?.cursor) file.onCursor(news.cursor);
        else file.refresh();
  };
  /** Adds to a set in a map, and returns a way to take it out again. */
  function register<T>(map: Map<string, Set<T>>, id: string, entry: T) {
    const set = map.get(id) ?? new Set();
    map.set(id, set.add(entry));
    return () => {
      set.delete(entry);
      if (!set.size && map.get(id) === set) map.delete(id);
    };
  }
  const send = (socket: WebSocket, message: LiveMessage | FileMessage) =>
    new Promise<void>((resolve) =>
      // Waits until it is written, so that a slow browser is not sent more than it can take.
      socket.send(JSON.stringify(message), () => resolve()),
    );

  /** Looks after a connection until it ends. Returns what to call when something may be new. */
  function attend({ socket, look, whoIs, leave }: Connection): () => void {
    let due = false; // something may be new
    let renewal = true; // it is time to say that this person is still here
    let working: Promise<void> | undefined;
    let answered = true;
    const work = async () => {
      while (due && socket.readyState === socket.OPEN) {
        due = false;
        const me = await whoIs();
        if (!me) return socket.close(4401);
        const isDue = renewal;
        renewal = false;
        due = (await look(me, isDue)) || due;
      }
    };
    const refresh = () => {
      due = true;
      working ??= work()
        .catch((error: unknown) => {
          if (error instanceof SessionNotFound || error instanceof FileNotFound)
            return socket.close(4404);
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
    const { promise: gone, resolve: setGone } = Promise.withResolvers<void>();
    open.set(socket, gone);
    socket.on("close", () => {
      clearInterval(timer);
      void Promise.resolve(working)
        .then(leave)
        .catch(() => {}) // it runs out by itself
        .then(() => {
          open.delete(socket);
          setGone();
        });
    });
    stopWatching ??= watchSessions(pool, wake, onFile, (error) =>
      report("server", error, { route: "live" }),
    );
    return refresh;
  }

  function follow({ socket, sessionId, after, whoIs }: Follower) {
    if (closed) return socket.terminate();
    const connectionId = randomUUID();
    let last = after;
    const refresh = attend({
      ...{ socket, whoIs },
      async look(me, isDue) {
        if (isDue) await markPresent(pool, me.id, sessionId, connectionId);
        const events = await readEvents(pool, me.id, sessionId, last, PAGE);
        const present = await listPresent(pool, sessionId);
        const role = await roleIn(pool, me.id, sessionId);
        if (!role) throw new SessionNotFound();
        last = events.at(-1)?.seq ?? last;
        const more = events.length === PAGE;
        await send(socket, { events, present, role, more });
        return more;
      },
      leave: () => markAbsent(pool, connectionId),
    });
    socket.on("close", register(wakers, sessionId, refresh));
    refresh();
  }

  /** For a text that people edit together. They send what they type as ordinary requests. */
  function followFile({
    socket,
    sessionId,
    fileId,
    after,
    whoIs,
  }: Follower & { fileId: string }) {
    if (closed) return socket.terminate();
    let last = after;
    let personId: string | undefined; // once it is certain that they may be here
    let client: string | undefined;
    const refresh = attend({
      ...{ socket, whoIs },
      async look(me) {
        const typed = await readTyped(pool, me.id, sessionId, fileId, last);
        personId = me.id;
        last = typed.last;
        const updates = typed.updates.map((u) => u.toString("base64"));
        await send(socket, { updates, last });
        return false;
      },
      async leave() {
        if (!personId) return;
        if (client)
          await sendCursor(pool, fileId, { client, personId, range: null });
        // Whoever left may only have read it, or may not write any more. What was typed still counts.
        const actor = { type: "system", id: "buildmoot" } as const;
        if (closed) return;
        setTimeout(() => {
          if (closed || files.has(fileId)) return;
          const request = { sessionId, actor, key: randomUUID() };
          keepFile(pool, request, fileId).catch((error: unknown) => {
            const isGone =
              error instanceof FileNotFound || error instanceof SessionNotFound;
            if (!isGone && !closed) report("server", error, { route: "live" });
          });
        }, PAUSE).unref();
      },
    });
    socket.on("message", (data) => {
      const message = readCursor(String(data));
      if (!message || !personId) return;
      client = message.client;
      sendCursor(pool, fileId, { ...message, personId }).catch(() => {}); // the next one follows soon
    });
    const onCursor = (cursor: Cursor) => {
      if (cursor.client !== client) void send(socket, { cursor });
    };
    socket.on("close", register(files, fileId, { refresh, onCursor }));
    refresh();
  }

  return {
    follow,
    followFile,
    /** Ends every connection. The browsers then look for a backend that still runs. */
    async close() {
      closed = true;
      for (const socket of open.keys()) socket.terminate();
      await Promise.all(open.values());
      await stopWatching?.();
    },
  };
}

/** What a browser says about its cursor, or null if it is something else. */
function readCursor(text: string): Pick<Cursor, "client" | "range"> | null {
  try {
    const { client, range } = JSON.parse(text);
    if (typeof client !== "string" || !/^[\w-]{1,40}$/.test(client))
      return null;
    if (range === null) return { client, range };
    const { anchor, head } = range;
    const isPlace = (x: unknown) => typeof x === "object" && x !== null;
    return isPlace(anchor) && isPlace(head)
      ? { client, range: { anchor, head } }
      : null;
  } catch {
    return null;
  }
}
