import type { Cursor, FileMessage } from "@buildmoot/shared";
import * as Y from "yjs";
import { keepConnected } from "./live.ts";

/** Where another person is in the text. */
export type OtherCursor = Cursor & {
  range: NonNullable<Cursor["range"]>;
  heardAt: number;
};
export interface TextState {
  isLoaded: boolean;
  isConnected: boolean;
  /** Whether the backend has everything that was typed here. */
  isSaved: boolean;
  /** Why the backend does not take what was typed. */
  problem: string;
}

interface TextOptions {
  /** Opens a connection that sends what comes after update number `after`. */
  connect: (after: number) => WebSocket;
  /** Saves what was typed. Throws a `Refused` if trying again is of no use. */
  save: (update: Uint8Array) => Promise<void>;
  onChange: (state: TextState) => void;
  onCursors: () => void;
  mayRetry?: () => Promise<boolean>;
  retryMs?: number;
  /** How long to wait for more letters before they are sent together. */
  pauseMs?: number;
}
/** The backend understood what it got and does not want it. */
export class Refused extends Error {}

const FROM_BACKEND = "backend";
/** Everyone says again where they are after this time, and is forgotten after three times that. */
const RENEWAL = 20_000;

const bytesOf = (base64: string) =>
  Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

/** A text that several people edit at the same moment. */
export function openText({
  connect,
  save,
  onChange,
  onCursors,
  mayRetry = async () => true,
  retryMs = 1000,
  pauseMs = 150,
}: TextOptions) {
  const doc = new Y.Doc();
  const text = doc.getText("text");
  const client = crypto.randomUUID();
  const others = new Map<string, OtherCursor>();
  let state: TextState = {
    ...{ isLoaded: false, isConnected: false, isSaved: true, problem: "" },
  };
  const change = (news: Partial<TextState>) =>
    onChange((state = { ...state, ...news }));

  let last = 0;
  let mine: Cursor["range"] = null;
  const sayCursor = () => {
    if (mine) connection.send(JSON.stringify({ client, range: mine }));
  };
  const onCursor = (cursor: Cursor) => {
    const { client, range } = cursor;
    // Someone new does not know yet where this person is.
    if (range && !others.has(client)) sayCursor();
    if (range) others.set(client, { ...cursor, range, heardAt: Date.now() });
    else others.delete(client);
    onCursors();
  };
  const renewal = setInterval(() => {
    sayCursor();
    for (const [client, { heardAt }] of others)
      if (heardAt < Date.now() - 3 * RENEWAL) others.delete(client);
    onCursors();
  }, RENEWAL);

  const connection = keepConnected({
    ...{ mayRetry, retryMs },
    connect: () => connect(last),
    onLost: () => {
      others.clear();
      onCursors();
      if (state.isConnected) change({ isConnected: false });
    },
    onMessage: (data) => {
      const message = JSON.parse(data) as FileMessage;
      if (message.cursor) onCursor(message.cursor);
      if (message.last === undefined) return true;
      const isBack = !state.isConnected;
      for (const update of message.updates ?? [])
        Y.applyUpdate(doc, bytesOf(update), FROM_BACKEND);
      last = message.last;
      if (isBack) {
        change({ isLoaded: true, isConnected: true });
        sayCursor();
        void push();
      }
      return true;
    },
  });

  // What was typed is sent in its order. Sending something twice does no harm.
  let unsent: Uint8Array[] = [];
  let sending: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  const later = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void push(), ms);
  };
  const push = () => {
    clearTimeout(timer);
    if (!unsent.length) return Promise.resolve();
    return (sending ??= (async () => {
      const count = unsent.length;
      try {
        await save(Y.mergeUpdates(unsent.slice(0, count)));
        unsent = unsent.slice(count);
        failures = 0;
        change({ isSaved: !unsent.length, problem: "" });
        if (unsent.length) later(pauseMs);
      } catch (error) {
        // It goes with what is typed next, which can put it right.
        if (error instanceof Refused) change({ problem: error.message });
        else later(Math.min(retryMs * 2 ** failures++, 15_000));
      } finally {
        sending = null;
      }
    })());
  };
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin === FROM_BACKEND) return;
    unsent.push(update);
    if (state.isSaved) change({ isSaved: false });
    if (!failures) later(pauseMs);
  });

  let cursorTimer: ReturnType<typeof setTimeout> | undefined;
  return {
    ...{ doc, text, others },
    disconnect: connection.disconnect,
    reconnect: connection.reconnect,
    /** Tells the others where this person is. */
    setCursor(anchor: number, head: number) {
      const place = (index: number) =>
        Y.relativePositionToJSON(
          Y.createRelativePositionFromTypeIndex(text, index),
        ) as object;
      mine = { anchor: place(anchor), head: place(head) };
      cursorTimer ??= setTimeout(() => {
        cursorTimer = undefined;
        sayCursor();
      }, 100);
    },
    /** Sends what is not sent yet. */
    flush: async () => {
      await sending;
      await push();
    },
    hasUnsent: () => unsent.length > 0,
    /** Ends the connection. What was typed last is still sent. */
    close() {
      clearInterval(renewal);
      clearTimeout(cursorTimer);
      connection.stop();
      void (async () => {
        await sending;
        await push();
        clearTimeout(timer);
      })();
    },
  };
}
export type LiveText = ReturnType<typeof openText>;

/** Where a cursor is now, or null if its place is not known here. */
export function placeOf(
  { doc, text }: Pick<LiveText, "doc" | "text">,
  { anchor, head }: OtherCursor["range"],
): { anchor: number; head: number } | null {
  const find = (place: object) => {
    try {
      const relative = Y.createRelativePositionFromJSON(place);
      const found = Y.createAbsolutePositionFromRelativePosition(relative, doc);
      return found?.type === text ? found.index : null;
    } catch {
      return null; // someone sent nonsense
    }
  };
  const [from, to] = [find(anchor), find(head)];
  return from === null || to === null ? null : { anchor: from, head: to };
}
