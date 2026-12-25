/** Something that people or agents put into a session. Every change of it is a new version. */
export const MAX_FILE = 10_000_000;
/** Longer text cannot be edited together, so it is kept like any other file. In bytes. */
export const MAX_TEXT = 500_000;
export const MAX_FILES = 200;
/** All files of a session together, in their newest versions. */
export const MAX_ALL_FILES = 100_000_000;

/** Which version of a file a message came with. */
export interface FileRef {
  fileId: string;
  version: number;
}

/** What a browser hears on `WS /api/sessions/:id/files/:fileId/live`. */
export interface FileMessage {
  /** What was typed since the last message, as Yjs updates in base64. */
  updates?: string[];
  /** The number of the last of them. Ask again from there after a lost connection. */
  last?: number;
  cursor?: Cursor;
}
/** Where someone is in a text. */
export interface Cursor {
  /** One open page. A person can have several. */
  client: string;
  personId: string;
  /** Yjs positions. Null when the person has left. */
  range: { anchor: object; head: object } | null;
}

/** Says what is wrong with a file's name, or returns null. Names can have folders in them. */
export function nameProblem(name: string): string | null {
  if (!name || name.length > 200)
    return "A file needs a name of at most 200 characters.";
  if (/[\p{Cc}\p{Cf}\\:*?"<>|]/u.test(name))
    return "This file's name has characters that not every computer can use.";
  if (name.split("/").some((part) => !part.trim() || /^\.|[. ]$/.test(part)))
    return "This file's name cannot be used.";
  return null;
}

/** A name that can be used, made from one that maybe cannot. */
export function tidyName(name: string): string {
  const tidy = name
    .toWellFormed()
    .replace(/[\p{Cc}\p{Cf}\\:*?"<>|/]+/gu, "-")
    .replace(/^[. ]+|[. ]+$/g, "");
  const dot = tidy.lastIndexOf(".");
  const end = dot > 0 && tidy.length - dot <= 12 ? tidy.slice(dot) : "";
  const start = end ? tidy.slice(0, dot) : tidy;
  return (
    start
      .slice(0, 150)
      .toWellFormed()
      .replace(/[. ]+$/, "") + end || "file"
  );
}

/** Such as "report 2.md". */
export function freeName(name: string, isTaken: (name: string) => boolean) {
  const [, start, end] = name.match(/^(.*?[^/])(\.[^./]*)?$/s)!;
  let free = name;
  for (let i = 2; isTaken(free); i++) free = `${start} ${i}${end ?? ""}`;
  return free;
}

/** How a page can show a file. */
export type Look = "markdown" | "html" | "image" | "pdf" | "text" | "none";
/** Types that are safe to show in a page of ours. Everything else is only downloaded. */
const TYPES: Record<string, [Look, string]> = {
  md: ["markdown", "text/plain; charset=utf-8"],
  markdown: ["markdown", "text/plain; charset=utf-8"],
  html: ["html", "text/html; charset=utf-8"],
  htm: ["html", "text/html; charset=utf-8"],
  svg: ["image", "image/svg+xml"],
  png: ["image", "image/png"],
  jpg: ["image", "image/jpeg"],
  jpeg: ["image", "image/jpeg"],
  gif: ["image", "image/gif"],
  webp: ["image", "image/webp"],
  pdf: ["pdf", "application/pdf"],
};
export function lookOf(name: string, isText: boolean): Look {
  const [look] = TYPES[endingOf(name)] ?? [];
  if (look === "markdown" || look === "html") return isText ? look : "none";
  return look ?? (isText ? "text" : "none");
}
/** Null for files that a browser should not open by itself. */
export const typeOf = (name: string): string | null =>
  TYPES[endingOf(name)]?.[1] ?? null;
const endingOf = (name: string) =>
  name.match(/\.([^./]+)$/)?.[1]!.toLowerCase() ?? "";

/** The text in a file, or null if it is something else or too long to edit together. */
export function readText(content: Uint8Array): string | null {
  if (content.length > MAX_TEXT || content.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      content,
    );
  } catch {
    return null;
  }
}

/** Such as "1.2 MB". */
export const sizeName = (bytes: number): string =>
  bytes < 1000
    ? `${bytes} bytes`
    : bytes < 1e6
      ? `${Math.round(bytes / 1000)} KB`
      : `${Number((bytes / 1e6).toFixed(1))} MB`;
