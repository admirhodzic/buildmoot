import { MAX_TEXT, readText } from "@buildmoot/shared";
import { diffWordsWithSpace } from "diff";
import * as Y from "yjs";

/** A text as many people can edit it at once. The browser uses the same name for it. */
const textIn = (doc: Y.Doc) => doc.getText("text");
const open = (state: Uint8Array): Y.Doc => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return doc;
};

export const contentOf = (state: Uint8Array): Buffer =>
  Buffer.from(textIn(open(state)).toString().toWellFormed());

/** Editors know one kind of line break, and count wrong if there are others. */
export const readLines = (content: Uint8Array): string | null =>
  readText(content)?.replace(/\r\n?/g, "\n") ?? null;

export function newText(text: string): Buffer {
  const doc = new Y.Doc();
  textIn(doc).insert(0, text);
  return Buffer.from(Y.encodeStateAsUpdate(doc));
}

/**
 * The update that turns `state` into `text`. Applied to a newer state, it keeps what others changed
 * since, so it only touches the words that are different.
 */
export function updateTo(state: Uint8Array, text: string): Buffer {
  const doc = open(state);
  const before = Y.encodeStateVector(doc);
  const shared = textIn(doc);
  doc.transact(() => {
    let at = 0;
    for (const { value, added, removed } of compare(shared.toString(), text)) {
      if (removed) shared.delete(at, value.length);
      else {
        if (added) shared.insert(at, value);
        at += value.length;
      }
    }
  });
  return Buffer.from(Y.encodeStateAsUpdate(doc, before));
}

interface Part {
  value: string;
  added?: boolean;
  removed?: boolean;
}
function compare(from: string, to: string): Part[] {
  const parts = diffWordsWithSpace(from, to, { timeout: 500 });
  if (parts) return parts;
  // Almost everything is different. Only what is the same at both ends stays.
  let start = 0;
  let end = 0;
  const most = Math.min(from.length, to.length);
  while (start < most && from[start] === to[start]) start++;
  while (end < most - start && from.at(-1 - end) === to.at(-1 - end)) end++;
  // Not in the middle of a character that takes two places.
  if (/[\ud800-\udbff]/.test(from[start - 1] ?? "")) start--;
  if (/[\udc00-\udfff]/.test(from[from.length - end] ?? "")) end--;
  return [
    { value: from.slice(0, start) },
    { value: from.slice(start, from.length - end), removed: true },
    { value: to.slice(start, to.length - end), added: true },
  ];
}

/** Adds an update from a browser. Returns null if it is damaged or if something before it is missing. */
export function addUpdate(state: Uint8Array, update: Uint8Array) {
  let doc: Y.Doc;
  try {
    doc = open(state);
    Y.applyUpdate(doc, update);
  } catch {
    return null;
  }
  if (doc.store.pendingStructs || doc.store.pendingDs) return null;
  const text = textIn(doc).toString();
  if (text.includes("\r") || text.includes("\0")) return null;
  return {
    state: Buffer.from(Y.encodeStateAsUpdate(doc)),
    isTooLong: Buffer.byteLength(text) > MAX_TEXT,
  };
}
