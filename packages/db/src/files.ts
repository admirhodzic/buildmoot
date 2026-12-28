import { createHash } from "node:crypto";
import {
  freeName,
  MAX_ALL_FILES,
  MAX_FILE,
  MAX_FILES,
  nameProblem,
  sizeName,
  type Actor,
  type EventPayloads,
  type FileRef,
  type Role,
} from "@buildmoot/shared";
import {
  clean,
  runCommand,
  type CommandContext,
  type Request,
} from "./events.ts";
import { transaction, type Pool, type Transaction } from "./index.ts";
import { checkRole } from "./roles.ts";
import { addUpdate, contentOf, newText, readLines, updateTo } from "./texts.ts";

/** There is no such file in this session, or it was removed. */
export class FileNotFound extends Error {}
/** Why this cannot be done to a file, in words for people. */
export class FileProblem extends Error {}

interface File {
  id: string;
  name: string;
  is_text: boolean;
  version: number;
  state: Buffer | null;
  last_update: number;
  editors: string[];
}
type Saved = Partial<
  Pick<
    EventPayloads["file.saved"],
    "runId" | "editors" | "restores" | "isAttached"
  >
> & { by?: Actor; causedBy?: number };

/** Finds a file and keeps others from changing it until the transaction ends. */
async function find(
  client: Transaction,
  sessionId: string,
  fileId: string,
): Promise<File> {
  const { rows } = await client.query<File>(
    "SELECT * FROM file WHERE id = $1 AND session_id = $2 AND NOT removed FOR UPDATE",
    [fileId, sessionId],
  );
  if (!rows[0]) throw new FileNotFound();
  return rows[0];
}

const contentAt = async (client: Transaction, id: string, number: number) => {
  const { rows } = await client.query<{
    content: Buffer;
    state: Buffer | null;
  }>(
    "SELECT content, state FROM file_version WHERE file_id = $1 AND number = $2",
    [id, number],
  );
  if (!rows[0]) throw new FileNotFound();
  return rows[0];
};

/** Everything that a session holds has to fit into a sandbox. */
async function checkRoom(
  client: Transaction,
  sessionId: string,
  size: number,
  fileId?: string,
): Promise<void> {
  if (size > MAX_FILE)
    throw new FileProblem(
      `A file can have ${sizeName(MAX_FILE)} at most, and this one has ${sizeName(size)}.`,
    );
  const { rows } = await client.query<{ files: number; size: number }>(
    `SELECT count(*)::int AS files, coalesce(sum(length(v.content)), 0)::float8 AS size
     FROM file f JOIN file_version v ON v.file_id = f.id AND v.number = f.version
     WHERE f.session_id = $1 AND NOT f.removed AND f.id IS DISTINCT FROM $2`,
    [sessionId, fileId ?? null],
  );
  if (rows[0]!.files >= MAX_FILES)
    throw new FileProblem(`A session can have ${MAX_FILES} files at most.`);
  if (rows[0]!.size + size > MAX_ALL_FILES)
    throw new FileProblem(
      `The files of a session can have ${sizeName(MAX_ALL_FILES)} at most. Remove some first.`,
    );
}

async function addVersion(
  { client, append }: CommandContext,
  file: File,
  content: Buffer,
  { by, causedBy, ...about }: Saved,
): Promise<FileRef> {
  const version = ++file.version;
  await client.query(
    "INSERT INTO file_version (file_id, number, content, state) VALUES ($1, $2, $3, $4)",
    [file.id, version, content, file.state],
  );
  await client.query(
    "UPDATE file SET version = $2, editors = '{}' WHERE id = $1",
    [file.id, version],
  );
  file.editors = [];
  const { id: fileId, name, is_text: isText } = file;
  const saved = { fileId, version, name, size: content.length, isText };
  await append("file.saved", { ...saved, ...about }, causedBy, by);
  return { fileId, version };
}

/** Makes a version of what people have typed since the last one, if that is different. */
async function keepEdits(context: CommandContext, file: File): Promise<void> {
  if (!file.editors.length) return;
  const content = contentOf(file.state!);
  const last = await contentAt(context.client, file.id, file.version);
  if (last.content.equals(content)) {
    await context.client.query("UPDATE file SET editors = '{}' WHERE id = $1", [
      file.id,
    ]);
    file.editors = [];
    return;
  }
  const { editors } = file;
  const by = { type: "person", id: editors.at(-1)! } as const;
  await addVersion(context, file, content, { by, editors });
}

async function addTyped(
  client: Transaction,
  file: File,
  state: Buffer,
  update: Buffer,
): Promise<void> {
  const number = ++file.last_update;
  file.state = state;
  await client.query(
    "UPDATE file SET state = $2, last_update = $3 WHERE id = $1",
    [file.id, state, number],
  );
  await client.query("INSERT INTO file_update VALUES ($1, $2, $3)", [
    ...[file.id, number, update],
  ]);
  // Who has missed more than this gets the whole text again.
  await client.query(
    "DELETE FROM file_update WHERE file_id = $1 AND number <= $2",
    [file.id, number - 200],
  );
  await client.query("SELECT pg_notify('file', $1)", [
    JSON.stringify({ fileId: file.id }),
  ]);
}

const NOT_TEXT = "This is not text, or it is too long to edit together.";

/**
 * Gives a file new content. For a text, `base` is the version that this was made from: what others
 * changed since then stays.
 */
async function change(
  context: CommandContext,
  sessionId: string,
  file: File,
  content: Buffer,
  about: Saved,
  base?: number,
): Promise<FileRef> {
  const { client } = context;
  await checkRoom(client, sessionId, content.length, file.id);
  if (file.is_text) {
    const text = readLines(content);
    if (text === null) throw new FileProblem(NOT_TEXT);
    await keepEdits(context, file);
    const from =
      base === undefined
        ? file.state!
        : (await contentAt(client, file.id, base)).state!;
    const update = updateTo(from, text);
    const next = addUpdate(file.state!, update);
    if (!next || next.isTooLong) throw new FileProblem(NOT_TEXT);
    content = contentOf(next.state);
    const last = await contentAt(client, file.id, file.version);
    if (last.content.equals(content))
      return { fileId: file.id, version: file.version };
    await addTyped(client, file, next.state, update);
  } else {
    const last = await contentAt(client, file.id, file.version);
    if (last.content.equals(content))
      return { fileId: file.id, version: file.version };
  }
  return addVersion(context, file, content, about);
}

async function create(
  context: CommandContext,
  sessionId: string,
  name: string,
  content: Buffer,
  about: Saved,
): Promise<FileRef> {
  const { client } = context;
  const problem = nameProblem(name);
  if (problem) throw new FileProblem(problem);
  await checkRoom(client, sessionId, content.length);
  const { rows: taken } = await client.query<{ name: string }>(
    "SELECT lower(name) AS name FROM file WHERE session_id = $1 AND NOT removed",
    [sessionId],
  );
  const names = new Set(taken.map((f) => f.name));
  const free = freeName(name, (n) => names.has(n.toLowerCase()));
  // A name such as "plan.docx" promises something else, whatever is in it now.
  const text = OTHER_KINDS.test(name) ? null : readLines(content);
  const { rows } = await client.query<File>(
    "INSERT INTO file (session_id, name, is_text, state) VALUES ($1, $2, $3, $4) RETURNING *",
    [sessionId, free, text !== null, text === null ? null : newText(text)],
  );
  const saved = text === null ? content : Buffer.from(text);
  return addVersion(context, rows[0]!, saved, about);
}
const OTHER_KINDS =
  /\.(docx?|xlsx?|pptx?|od[tsp]|pdf|zip|png|jpe?g|gif|webp|mp[34]|wav)$/i;

const hash = (content: Buffer) =>
  createHash("sha256").update(content).digest("hex");

/** Puts a new file into a session. If its name is taken, it gets a number. */
export function addFile(
  pool: Pool,
  request: Request,
  name: string,
  content: Buffer,
  isAttached = false,
): Promise<FileRef> {
  const { sessionId } = request;
  const input = { name, hash: hash(content), isAttached };
  return runCommand(pool, { ...request, name: "addFile", input }, (context) =>
    create(context, sessionId, name, content, isAttached ? { isAttached } : {}),
  );
}

/** A person puts a new version of a file in place of the newest one. */
export function replaceFile(
  pool: Pool,
  request: Request,
  fileId: string,
  content: Buffer,
): Promise<FileRef> {
  const input = { fileId, hash: hash(content) };
  const command = { ...request, name: "replaceFile", input };
  return runCommand(pool, command, async (context) => {
    const { sessionId } = request;
    const file = await find(context.client, sessionId, fileId);
    return change(context, sessionId, file, content, {});
  });
}

/** Brings back an earlier version, as a new one. */
export function restoreFile(
  pool: Pool,
  request: Request,
  fileId: string,
  version: number,
): Promise<FileRef> {
  const input = { fileId, version };
  const command = { ...request, name: "restoreFile", input };
  return runCommand(pool, command, async (context) => {
    const { client } = context;
    const { sessionId } = request;
    const file = await find(client, sessionId, fileId);
    const { content } = await contentAt(client, fileId, version);
    return change(context, sessionId, file, content, { restores: version });
  });
}

/** Makes a version of what people have typed. Does nothing if there is no news. */
export function keepFile(
  pool: Pool,
  request: Request,
  fileId: string,
): Promise<object> {
  const command = { ...request, name: "keepFile", input: { fileId } };
  return runCommand(pool, command, async (context) => {
    const file = await find(context.client, request.sessionId, fileId);
    await keepEdits(context, file);
    return {};
  });
}

/** A file disappears from the session. Its versions stay in the database. */
export function removeFile(
  pool: Pool,
  request: Request,
  fileId: string,
): Promise<object> {
  const command = { ...request, name: "removeFile", input: { fileId } };
  return runCommand(pool, command, async (context) => {
    const { client, append } = context;
    await keepEdits(context, await find(client, request.sessionId, fileId));
    await client.query("UPDATE file SET removed = true WHERE id = $1", [
      fileId,
    ]);
    await append("file.removed", { fileId });
    return {};
  });
}

export function commentOnFile(
  pool: Pool,
  request: Request,
  { fileId, version }: FileRef,
  quote: string,
  text: string,
): Promise<{ commentId: string }> {
  const input = { fileId, version, quote, text };
  const needs = "viewer" as const;
  const command = { ...request, name: "commentOnFile", input, needs };
  return runCommand(pool, command, async ({ client, append }) => {
    const file = await find(client, request.sessionId, fileId);
    if (version > file.version) throw new FileNotFound();
    const { rows } = await client.query<{ id: string }>(
      "INSERT INTO file_comment (file_id) VALUES ($1) RETURNING id",
      [fileId],
    );
    const commentId = rows[0]!.id;
    await append("file.commented", { commentId, ...input });
    return { commentId };
  });
}

export function resolveComment(
  pool: Pool,
  request: Request,
  commentId: string,
): Promise<object> {
  const command = { ...request, name: "resolveComment", input: { commentId } };
  return runCommand(pool, command, async ({ client, append }) => {
    const { rows } = await client.query<{ is_resolved: boolean }>(
      `SELECT is_resolved FROM file_comment c JOIN file f ON f.id = c.file_id
       WHERE c.id = $1 AND f.session_id = $2`,
      [commentId, request.sessionId],
    );
    if (!rows[0]) throw new FileNotFound();
    if (rows[0].is_resolved) return {}; // someone else was faster
    await client.query(
      "UPDATE file_comment SET is_resolved = true WHERE id = $1",
      [commentId],
    );
    await append("file.comment_resolved", { commentId });
    return {};
  });
}

/** Makes sure that what comes with a message is in the same session. */
export async function checkFiles(
  client: Transaction,
  sessionId: string,
  files: FileRef[],
): Promise<void> {
  const { rows } = await client.query(
    `SELECT FROM jsonb_to_recordset($2) AS r("fileId" uuid, version integer)
     JOIN file f ON f.id = r."fileId" AND f.session_id = $1 AND NOT f.removed AND r.version BETWEEN 1 AND f.version`,
    [sessionId, JSON.stringify(files)],
  );
  if (rows.length !== files.length) throw new FileNotFound();
}

const MINE = `file f JOIN session s ON s.id = f.session_id
  JOIN member m ON m.workspace_id = s.workspace_id AND m.person_id = $1
  WHERE s.id = $2 AND f.id = $3`;

/** For someone in the session's workspace. Without a `version`, a text as it is at this moment. */
export async function readFile(
  pool: Pool,
  personId: string,
  sessionId: string,
  fileId: string,
  version: number | null = null,
): Promise<{ name: string; content: Buffer }> {
  const { rows } = await pool.query<{
    name: string;
    state: Buffer | null;
    content: Buffer | null;
  }>(
    `SELECT f.name, CASE WHEN $4::integer IS NULL THEN f.state END AS state,
       (SELECT content FROM file_version v WHERE v.file_id = f.id AND number = coalesce($4, f.version)) AS content
     FROM ${MINE}`,
    [personId, sessionId, fileId, version],
  );
  const { name, state, content } = rows[0] ?? {};
  if (!name || !content) throw new FileNotFound();
  return { name, content: state ? contentOf(state) : content };
}

/** Adds what someone typed. Sending the same thing again changes nothing. */
export function typeInFile(
  pool: Pool,
  personId: string,
  sessionId: string,
  fileId: string,
  update: Buffer,
): Promise<void> {
  return transaction(pool, async (client) => {
    const { rows } = await client.query<File & { role: Role }>(
      `SELECT f.*, m.role FROM ${MINE} AND f.is_text AND NOT f.removed FOR UPDATE OF f`,
      [personId, sessionId, fileId],
    );
    const file = rows[0];
    if (!file) throw new FileNotFound();
    checkRole(file.role, "editor");
    const next = addUpdate(file.state!, update);
    if (!next)
      throw new FileProblem("This change cannot be read. Reload the page.");
    if (next.state.equals(file.state!)) return;
    if (next.isTooLong && next.state.length > file.state!.length)
      throw new FileProblem("The text is too long now, so this is not saved.");
    await addTyped(client, file, next.state, update);
    await client.query(
      "UPDATE file SET editors = array_append(array_remove(editors, $2), $2) WHERE id = $1",
      [fileId, personId],
    );
  });
}

/** What was typed after update number `after`, for someone in the workspace. */
export async function readTyped(
  pool: Pool,
  personId: string,
  sessionId: string,
  fileId: string,
  after: number,
): Promise<{ updates: Buffer[]; last: number }> {
  // Everything comes from one moment, because it is one statement.
  const { rows } = await pool.query<{
    last: number;
    state: Buffer | null;
    updates: Buffer[] | null;
  }>(
    `SELECT f.last_update AS last, u.updates,
       CASE WHEN $4 = 0 OR $4 + coalesce(cardinality(u.updates), 0) <> f.last_update THEN f.state END AS state
     FROM (SELECT f.* FROM ${MINE} AND f.is_text AND NOT f.removed) f LEFT JOIN LATERAL (
       SELECT array_agg(data ORDER BY number) AS updates FROM file_update WHERE file_id = f.id AND number > $4) u ON true`,
    [personId, sessionId, fileId, after],
  );
  if (!rows[0]) throw new FileNotFound();
  const { last, state, updates } = rows[0];
  return { last, updates: state ? [state] : (updates ?? []) };
}

/** A file as an agent gets it. */
export interface GivenFile extends FileRef {
  name: string;
  content: Buffer;
}

/** For runners. All files of a session in their newest versions, with what people have typed until now. */
export async function takeFiles(
  pool: Pool,
  { id, sessionId }: { id: string; sessionId: string },
): Promise<GivenFile[]> {
  const command = {
    ...{ sessionId, key: `run:${id}:files`, name: "takeFiles", input: {} },
    actor: { type: "system", id: "buildmoot" } as const,
  };
  const { files } = await runCommand(pool, command, async (context) => {
    const { rows } = await context.client.query<File>(
      "SELECT * FROM file WHERE session_id = $1 AND NOT removed ORDER BY name FOR UPDATE",
      [sessionId],
    );
    for (const file of rows) await keepEdits(context, file);
    return { files: rows.map((f) => ({ fileId: f.id, version: f.version })) };
  });
  return readGiven(pool, sessionId, files);
}

export async function readGiven(
  pool: Pool,
  sessionId: string,
  files: FileRef[],
): Promise<GivenFile[]> {
  const given = [];
  // One after another, because together they can be large.
  for (const { fileId, version } of files) {
    const { rows } = await pool.query<GivenFile>(
      `SELECT f.id AS "fileId", v.number AS version, f.name, v.content
       FROM file f JOIN file_version v ON v.file_id = f.id WHERE f.session_id = $1 AND f.id = $2 AND v.number = $3`,
      [sessionId, fileId, version],
    );
    given.push(...rows);
  }
  return given;
}

/** What an agent left. `base` is the file and version that it was made from. */
export interface MadeFile {
  name: string;
  content: Buffer;
  base?: FileRef;
}

/** Saves what an agent made. Returns what could not be saved, and why. */
export async function saveMade(
  context: CommandContext,
  { sessionId, id: runId }: { sessionId: string; id: string },
  by: Actor,
  causedBy: number,
  files: MadeFile[],
): Promise<{ name: string; problem: string }[]> {
  const unsaved = [];
  for (const { name: raw, content, base } of files) {
    const name = clean(raw);
    const about = { by, causedBy, runId };
    try {
      const file = base && (await findOrNull(context.client, sessionId, base));
      if (file)
        await change(context, sessionId, file, content, about, base.version);
      else await create(context, sessionId, name, content, about);
    } catch (error) {
      // Found out before anything about this file is written.
      if (!(error instanceof FileProblem)) throw error;
      unsaved.push({ name, problem: error.message });
    }
  }
  return unsaved;
}
const findOrNull = (client: Transaction, sessionId: string, base: FileRef) =>
  find(client, sessionId, base.fileId).catch((error: unknown) => {
    if (error instanceof FileNotFound) return null; // someone removed it
    throw error;
  });
