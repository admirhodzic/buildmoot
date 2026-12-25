// Compares what the page shows with what Git itself says about the same change.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { isTest, readPatch, testsFirst, type FileChange } from "./patch.ts";

type Files = Record<string, { text: string | Buffer; mode?: string }>;

function createRepository(t: TestContext) {
  const folder = mkdtempSync(path.join(tmpdir(), "buildmoot-patch-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const git = (args: string[], input: string | Buffer = "") =>
    execFileSync("git", ["-c", "core.protectNTFS=false", ...args], {
      cwd: folder,
      input,
      maxBuffer: 1e8,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "", GIT_CONFIG_NOSYSTEM: "1" },
    });
  git(["init", "--quiet"]);
  /** Makes a tree without files on disk, because Windows does not allow all of these names. */
  const treeOf = (files: Files) => {
    git(["read-tree", "--empty"]);
    const blobs: Buffer[] = []; // written by one process, because starting many is slow
    const entries = Object.entries(files).map(([name, { text, mode }]) => {
      const data = Buffer.from(text);
      blobs.push(Buffer.from(`blob\ndata ${data.length}\n`), data);
      blobs.push(Buffer.from("\n"));
      const id = createHash("sha1")
        .update(`blob ${data.length}\0`)
        .update(data)
        .digest("hex");
      return `${mode ?? "100644"} ${id}\t${name}\0`;
    });
    git(["fast-import", "--quiet"], Buffer.concat(blobs));
    git(["update-index", "-z", "--index-info"], entries.join(""));
    return git(["write-tree"]).toString().trim();
  };
  return (before: Files, after: Files) => {
    const trees = [treeOf(before), treeOf(after)];
    const diff = (...args: string[]) =>
      git(["diff", "--find-renames", ...args, ...trees]).toString();
    const files = readPatch(diff("--binary"));
    check(files, before, after, diff);
    return files;
  };
}

/** Name, status and counts must be Git's, and the lines must turn the old files into the new ones. */
function check(
  files: FileChange[],
  before: Files,
  after: Files,
  diff: (...args: string[]) => string,
) {
  const letters = {
    ...{ changed: "M", new: "A", deleted: "D", renamed: "R", copied: "C" },
  };
  const names = diff("--name-status", "-z").split("\0").slice(0, -1);
  const expected: string[][] = [];
  while (names.length) {
    const letter = names.shift()![0]!;
    const name = names.splice(0, letter === "R" ? 2 : 1);
    // In a patch, a file that becomes a link is deleted and then new.
    if (letter === "T") expected.push(["D", ...name], ["A", ...name]);
    else expected.push([letter, ...name]);
  }
  assert.deepEqual(
    files.map((f) => [
      letters[f.status],
      ...(f.status === "renamed" ? [f.oldPath] : []),
      f.path,
    ]),
    expected,
  );
  const counts = diff("--numstat", "-z", "--no-renames").split("\0");
  const isTwice = (f: FileChange) =>
    files.filter((g) => g.path === f.path).length > 1;
  for (const f of files.filter((f) => f.status !== "renamed" && !isTwice(f)))
    assert.ok(
      counts.includes(
        `${f.isBinary ? "-\t-" : `${f.added}\t${f.removed}`}\t${f.path}`,
      ),
      f.path,
    );

  const result = new Map(Object.entries(before));
  for (const f of files) if (f.status !== "copied") result.delete(f.oldPath);
  for (const f of files) {
    if (f.status === "deleted") continue;
    const old = f.status === "new" ? undefined : before[f.oldPath];
    if (f.isBinary) result.set(f.path, after[f.path]!);
    else {
      const text = apply(String(old?.text ?? ""), f);
      const mode = f.mode ?? old?.mode;
      result.set(f.path, { text, ...(mode && { mode }) });
    }
  }
  const plain = (all: Iterable<[string, Files[string]]>) =>
    [...all]
      .map(([n, { text, mode = "100644" }]) => [n, String(text), mode])
      .sort();
  assert.deepEqual(plain(result), plain(Object.entries(after)));
}
function apply(text: string, file: FileChange): string {
  const old = text.split(/(?<=\n)/);
  const out: string[] = [];
  let at = 0;
  for (const { lines } of file.hunks) {
    const first = lines.find((l) => l.before !== null)?.before;
    while (first && at < first - 1) out.push(old[at++]!);
    if (!first) {
      const next = lines[0]!.after!; // only new lines
      while (out.length < next - 1) out.push(old[at++]!);
    }
    for (const line of lines) {
      const whole = line.text + (line.isCutOff ? "" : "\n");
      if (line.before !== null) assert.equal(old[at++], whole);
      if (line.after === null) continue;
      out.push(whole);
      assert.equal(line.after, out.length);
    }
  }
  return [...out, ...old.slice(at)].join("");
}

const file = (text: string | Buffer, mode?: string) => ({
  text,
  ...(mode && { mode }),
});
const numbers = (n: number) =>
  Array.from({ length: n }, (_, i) => `line ${i}\n`).join("");

test("new, deleted, renamed and changed files are shown as Git sees them", (t) => {
  const compare = createRepository(t);
  const files = compare(
    {
      "changed.txt": file(numbers(60)),
      "deleted.txt": file("gone\nfor good\n"),
      "old name.txt": file(numbers(30)),
      "moved.txt": file(numbers(20).replaceAll("line", "row")),
      "run.sh": file("#!/bin/sh\n"),
      "becomes-link": file("text\n"),
      "picture.png": file(Buffer.from([0, 1, 2, 255])),
      "empties.txt": file("x\n"),
    },
    {
      "changed.txt": file(
        numbers(60).replace("line 3\n", "").replace("line 50", "LINE 50"),
      ),
      "new b/name.txt": file(numbers(30).replace("line 9\n", "nine\n")),
      "folder/moved.txt": file(numbers(20).replaceAll("line", "row")),
      "run.sh": file("#!/bin/sh\n", "100755"),
      "becomes-link": file("run.sh", "120000"),
      "picture.png": file(Buffer.from([0, 9, 9, 255])),
      "empties.txt": file(""),
      "added.txt": file("one\ntwo\n"),
      "empty b/empty": file(""),
    },
  );
  const find = (name: string) => files.find((f) => f.path === name)!;
  assert.equal(find("changed.txt").hunks.length, 2);
  assert.equal(find("new b/name.txt").oldPath, "old name.txt");
  assert.deepEqual(find("folder/moved.txt").hunks, []);
  assert.deepEqual(
    [find("run.sh").oldMode, find("run.sh").mode],
    ["100644", "100755"],
  );
  assert.equal(find("picture.png").isBinary, true);
  assert.equal(find("empty b/empty").status, "new");
});

test("unusual names and contents do not confuse it", (t) => {
  const compare = createRepository(t);
  const patchlike =
    "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-- a\n++ b\n\\ No newline at end of file\nGIT binary patch\n";
  const names = [
    "ž š/đ.txt",
    'quo"te.txt',
    "back\\slash.txt",
    "tab\there.txt",
    "line\nbreak.txt",
    "a b/a b/b/a.txt",
    " spaces ",
    "日本 😀.md",
    "bell\u0007.txt",
    "a/b/c b/a/b/c",
  ];
  const contents = [
    ...["no line break", "\n", "\n\n", "a\r\nb\r\n", " \n\t\n", patchlike],
    ...["\u2028x\n\u0085y\n", "a\rb\n", "-\n+\n \n\\\n"],
  ];
  const before: Files = {};
  const after: Files = {};
  names.forEach((name, i) => {
    if (i % 3) before[name] = file(contents[i % contents.length]!);
    if (i % 4) after[name] = file(contents[(i + 5) % contents.length]!);
  });
  names.forEach((name, i) => {
    before[`from/${name}`] = file(`${i}${name}\n${numbers(12)}`);
    after[`to/${name}`] = file(`${i}${name}\n${numbers(12)}end`);
  });
  contents.forEach((text, i) =>
    contents.forEach((other, j) => {
      before[`mix/${i}-${j}`] = file(text);
      after[`mix/${i}-${j}`] = file(other);
    }),
  );
  compare(before, after);
});

test("many random changes come out as Git made them", (t) => {
  const compare = createRepository(t);
  let state = 7;
  const random = (n: number) =>
    (state = (state * 48271) % 2147483647) % Math.max(n, 1);
  const words = ["", "a", "b", "-", "+", " ", "\\", "@@ -1 +1 @@", "}"];
  const make = () =>
    Array.from({ length: random(40) }, () => words[random(words.length)]);
  const before: Files = {};
  const after: Files = {};
  for (let i = 0; i < 300; i++) {
    const old = make();
    const changed = [...old];
    for (let n = random(6); n > 0; n--)
      changed.splice(
        random(changed.length),
        random(4),
        ...make().slice(0, random(4)),
      );
    const end = () => (random(2) ? "\n" : "");
    if (random(8)) before[`f${i}`] = file(old.join("\n") + end());
    if (random(8)) after[`f${i}`] = file(changed.join("\n") + end());
  }
  assert.ok(compare(before, after).length > 200);
});

test("a patch that is cut off or not from Git is refused", () => {
  assert.deepEqual(readPatch(""), []);
  const good =
    "diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n";
  assert.equal(readPatch(good)[0]!.added, 1);
  for (const bad of [
    good.slice(0, -3),
    `${good}more\n`,
    good.replace("index", "indent"),
    "hello",
  ])
    assert.throws(() => readPatch(bad), /not understood/, bad);
});

test("tests that were changed or removed come first", () => {
  const yes = ["a.test.ts", "test/a.py", "src/__tests__/a.js", "FooTest.java"];
  const no = ["latest.ts", "contest/a.ts", "src/protest.go", "attestation.md"];
  assert.deepEqual([...yes, "spec/a_spec.rb"].filter(isTest).length, 5);
  assert.deepEqual(no.filter(isTest), []);
  const change = (name: string, more = "") =>
    `diff --git a/${name} b/${name}\n${more}`;
  const files = readPatch(
    [
      change("a.ts"),
      change("b.test.ts", "new file mode 100644\n"),
      change("c.test.ts", "deleted file mode 100644\n"),
      change("d.test.ts"),
      change("e.ts"),
    ].join(""),
  );
  assert.deepEqual(
    testsFirst(files).map((f) => f.path),
    ["c.test.ts", "d.test.ts", "a.ts", "b.test.ts", "e.ts"],
  );
});
