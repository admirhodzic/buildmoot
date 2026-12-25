import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { GivenFile, MadeFile } from "@buildmoot/db";
import { MAX_FILE, MAX_FILES, sizeName, type FileRef } from "@buildmoot/shared";
import { inputOf, type Sandbox } from "./sandbox.ts";

/** Where an agent finds the session's files, and where it leaves what people should get. */
export const FILES = "/work/files";
/** For what an agent needs only for its work. */
export const SCRATCH = "/tmp/scratch";

/** What an agent left in one run can have this size together. In bytes. */
const MAX_MADE = 50_000_000;

/** The files that an agent was given, by their place in FILES. */
export type Given = Map<string, FileRef & { hash: string }>;

export interface Made {
  files: MadeFile[];
  unsaved: { name: string; problem: string }[];
}

/**
 * Puts files into the sandbox and notes them in `given`. If something is there already, they go into
 * `folder` instead, so that they do not replace what the agent made. Returns their places in FILES.
 */
export async function putFiles(
  sandbox: Sandbox,
  given: Given,
  files: GivenFile[],
  folder: string,
): Promise<string[]> {
  const line = (name: string, data: string) =>
    `${JSON.stringify({ name, folder, data })}\n`;
  const lines = function* () {
    for (const { name, content } of files)
      yield line(name, content.toString("base64"));
  };
  let size = 0;
  for (const { name, content } of files)
    size +=
      Buffer.byteLength(line(name, "")) + 4 * Math.ceil(content.length / 3);
  let output = "";
  const exit = await sandbox.exec('mkdir -p "$2" "$3" && node -e "$1" "$2"', {
    args: [PUT, FILES, SCRATCH],
    input: { size, stream: Readable.from(lines(), { objectMode: false }) },
    onOutput: (t) => (output += t),
  });
  if (exit !== 0)
    throw new Error(
      `The sandbox did not take the files: ${output.slice(-500)}`,
    );
  const places = output.split("\n").filter(Boolean);
  return files.flatMap(({ fileId, version, content }, i) => {
    const place: string | null = JSON.parse(places[i] ?? "null");
    if (place === null) return []; // for example a folder with the name of another file
    const hash = createHash("sha256").update(content).digest("hex");
    given.set(place, { fileId, version, hash });
    return [place];
  });
}

/** Everything in FILES that is new or different from what was given. */
export async function collectFiles(
  sandbox: Sandbox,
  given: Given,
): Promise<Made> {
  const known = Object.fromEntries([...given].map(([k, v]) => [k, v.hash]));
  const settings = { known, MAX_FILE, MAX_FILES, MAX_MADE };
  const parts: string[] = [];
  let length = 0;
  const exit = await sandbox.exec('node -e "$1" "$2" 2>/dev/null', {
    args: [COLLECT, FILES],
    input: inputOf(JSON.stringify(settings)),
    onOutput(text) {
      // The agent had full control in there, so the size is checked here as well.
      if ((length += text.length) <= 2 * MAX_MADE) parts.push(text);
    },
  });
  if (exit !== 0 || length > 2 * MAX_MADE)
    throw new Error(`The files could not be collected: exit code ${exit}`);
  const made: Made = { files: [], unsaved: [] };
  for (const line of parts.join("").split("\n")) {
    if (!line) continue;
    const { name, data, problem } = JSON.parse(line);
    if (typeof data === "string") {
      const base = given.get(name);
      const content = Buffer.from(data, "base64");
      made.files.push({ name: String(name), content, ...(base && { base }) });
    } else
      made.unsaved.push({
        name: String(name),
        problem:
          problem === "size"
            ? `It is larger than ${sizeName(MAX_FILE)}.`
            : "There were too many files, or they were too large together.",
      });
  }
  return made;
}

/** Runs in the sandbox. Prints where each file went, or null if it did not work. */
const PUT = String.raw`
const { existsSync, mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const root = process.argv[1];
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { name, folder, data } = JSON.parse(line);
  let place = existsSync(join(root, name)) ? folder + "/" + name : name;
  try {
    mkdirSync(dirname(join(root, place)), { recursive: true });
    writeFileSync(join(root, place), Buffer.from(data, "base64"));
  } catch {
    place = null;
  }
  console.log(JSON.stringify(place));
});
`;

/** Runs in the sandbox. Links are left out, because they can point to anything. */
const COLLECT = String.raw`
const { createHash } = require("node:crypto");
const { readdirSync, readFileSync, statSync } = require("node:fs");
const { join } = require("node:path");
const root = process.argv[1];
const { known, MAX_FILE, MAX_FILES, MAX_MADE } = JSON.parse(readFileSync(0, "utf8"));
const SKIPPED = ["node_modules", "__pycache__", "venv"];
const say = (entry) => process.stdout.write(JSON.stringify(entry) + "\n");
let count = 0;
let size = 0;
const look = (folder) => {
  for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
    // "~$" and "~" are what office programs and editors leave while a file is open.
    if (entry.name.startsWith(".") || entry.name.startsWith("~$") || entry.name.endsWith("~")) continue;
    const name = folder ? folder + "/" + entry.name : entry.name;
    if (entry.isDirectory() && !SKIPPED.includes(entry.name)) look(name);
    if (!entry.isFile()) continue;
    let content;
    try {
      if (statSync(join(root, name)).size > MAX_FILE) {
        if (++count <= MAX_FILES) say({ name, problem: "size" });
        continue;
      }
      content = readFileSync(join(root, name));
    } catch {
      continue; // it has just disappeared
    }
    if (known[name] === createHash("sha256").update(content).digest("hex")) continue;
    if (++count > MAX_FILES || (size += content.length) > MAX_MADE) {
      say({ name, problem: "all" });
      process.exit();
    }
    say({ name, data: content.toString("base64") });
  }
};
look("");
`;
