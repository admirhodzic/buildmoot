import type { SessionEvent } from "@buildmoot/shared";

export interface FileVersion {
  version: number;
  /** In bytes. */
  size: number;
  /** The id of a person or an agent. */
  by: string;
  /** Everyone who edited it, if that was more than one person. */
  editors: string[];
  at: string;
  runId?: string;
  restores?: number;
}
export interface FileComment {
  id: string;
  version: number;
  /** The part of the text that it is about, or empty. */
  quote: string;
  text: string;
  by: string;
  at: string;
  resolvedBy?: string;
}
export interface SessionFile {
  id: string;
  name: string;
  isText: boolean;
  /** Oldest first. There is always one. */
  versions: FileVersion[];
  comments: FileComment[];
  removedBy?: string;
}

export const newest = (file: SessionFile): FileVersion => file.versions.at(-1)!;
export const openComments = (file: SessionFile) =>
  file.comments.filter((c) => !c.resolvedBy);

/** Works out the session's files, by their ids, from its events, which must be in order. */
export function toFiles(events: SessionEvent[]): Map<string, SessionFile> {
  const files = new Map<string, SessionFile>();
  const comments = new Map<string, FileComment>();
  for (const { type, payload, actor, createdAt: at } of events) {
    const by = actor.id;
    if (type === "file.saved") {
      const { fileId: id, name, isText, editors = [], ...about } = payload;
      const { version, size, runId, restores } = about;
      const file: SessionFile = files.get(id) ?? {
        ...{ id, name, isText, versions: [], comments: [] },
      };
      files.set(id, file);
      file.versions.push({ version, size, by, editors, at, runId, restores });
    }
    if (type === "file.removed") {
      const file = files.get(payload.fileId);
      if (file) file.removedBy = by;
    }
    if (type === "file.commented") {
      const { commentId: id, version, quote, text } = payload;
      const comment = { id, version, quote, text, by, at };
      comments.set(id, comment);
      files.get(payload.fileId)?.comments.push(comment);
    }
    if (type === "file.comment_resolved") {
      const comment = comments.get(payload.commentId);
      if (comment) comment.resolvedBy = by;
    }
  }
  return files;
}

/** Something that a person did with a file by itself, and not with a message. */
export interface FileNote {
  kind: "file";
  seq: number;
  by: string;
  at: string;
  fileId: string;
  what: "added" | "edited" | "restored" | "removed" | "commented on";
  /** For what was edited: the first and the last version of that. */
  versions?: [number, number];
  /** What was said about it. */
  text?: string;
}

/** Undefined if the event is not about a file, or if it shows in another way. */
export function toFileNote(event: SessionEvent): FileNote | undefined {
  const { type, payload, seq, actor, createdAt: at } = event;
  const note = { kind: "file", seq, by: actor.id, at } as const;
  if (type === "file.removed")
    return { ...note, fileId: payload.fileId, what: "removed" };
  if (type === "file.commented") {
    const { fileId, text } = payload;
    return { ...note, fileId, text, what: "commented on" };
  }
  if (type !== "file.saved" || payload.runId || payload.isAttached)
    return undefined;
  const { fileId, version, restores } = payload;
  if (version === 1) return { ...note, fileId, what: "added" };
  const what = restores ? "restored" : "edited";
  return { ...note, fileId, what, versions: [version, version] };
}

/** Whether `next` only continues what `last` says, such as someone who types with pauses. */
export const continues = (last: FileNote, next: FileNote): boolean =>
  last.what === "edited" &&
  next.what === "edited" &&
  last.fileId === next.fileId &&
  last.by === next.by;

/** What an agent is asked when people want it to work on their comments. */
export function commentsTask(
  agent: string,
  name: string,
  comments: Pick<FileComment, "quote" | "text">[],
): string {
  const list = comments.map(({ quote, text }) => {
    const about = quote && `About “${quote.replace(/\s+/g, " ").trim()}”: `;
    return `- ${about}${text.trim()}`;
  });
  return `@${agent} Change “${name}” so that it takes these comments into account:\n\n${list.join("\n")}`;
}
