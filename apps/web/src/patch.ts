export interface Line {
  kind: "same" | "added" | "removed";
  text: string;
  /** Line numbers in the old and the new file. */
  before: number | null;
  after: number | null;
  /** The file ends here without a line break. */
  isCutOff: boolean;
}
export interface Hunk {
  /** As in the patch, with the name of the surrounding function if Git found one. */
  heading: string;
  lines: Line[];
}
export interface FileChange {
  status: "changed" | "new" | "deleted" | "renamed" | "copied";
  path: string;
  /** The name before, for a file that was renamed or copied. */
  oldPath: string;
  /** What the file is, as Git writes it, such as 100755 for a program. Null when it does not say. */
  oldMode: string | null;
  mode: string | null;
  isBinary: boolean;
  added: number;
  removed: number;
  hunks: Hunk[];
}

const ESCAPES: Record<string, number> = {
  ...{ a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 },
  ...{ '"': 34, "\\": 92 },
};
/** Git puts names with unusual characters in quotes, and writes some of their bytes as numbers. */
function unquote(name: string): string {
  if (!name.startsWith('"')) return name;
  const bytes: number[] = [];
  const pattern = /\\([0-7]{3})|\\(.)|([^\\]+)/gsu;
  for (const [, octal, letter, plain] of name.slice(1, -1).matchAll(pattern)) {
    if (octal) bytes.push(parseInt(octal, 8));
    else if (letter) bytes.push(ESCAPES[letter]!);
    else bytes.push(...new TextEncoder().encode(plain));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** The name in "a/name b/name". Only used when both are the same, because Git names renames apart. */
function nameOf(header: string): string {
  const second = header.startsWith('"')
    ? header.slice(header.length / 2 + 1)
    : header.slice((header.length + 1) / 2);
  return unquote(second.trimStart()).slice(2);
}

/**
 * Reads a patch that `git diff` made. Throws if it does not understand something, so that nothing is
 * left out without anybody noticing.
 */
export function readPatch(patch: string): FileChange[] {
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const files: FileChange[] = [];
  let at = 0;
  const fail = (): never => {
    throw new Error(`Line ${at + 1} of the patch is not understood.`);
  };

  while (at < lines.length) {
    const header = lines[at]!.match(/^diff --git (.*)$/s)?.[1] ?? fail();
    at++;
    const path = nameOf(header);
    const file: FileChange = {
      ...{ status: "changed", path, oldPath: path },
      ...{ oldMode: null, mode: null, isBinary: false },
      ...{ added: 0, removed: 0, hunks: [] },
    };
    files.push(file);
    for (; at < lines.length; at++) {
      const line = lines[at]!;
      if (/^(diff --git|@@) /.test(line) || line === "GIT binary patch") break;
      const [, key, value = ""] =
        line.match(
          /^(old mode|new mode|new file mode|deleted file mode|(?:dis)?similarity index|rename from|rename to|copy from|copy to|index|---|\+\+\+) (.*)$/s,
        ) ?? fail();
      if (key === "old mode") file.oldMode = value;
      if (key === "new mode") file.mode = value;
      if (key === "new file mode")
        Object.assign(file, { status: "new", mode: value });
      if (key === "deleted file mode")
        Object.assign(file, { status: "deleted", oldMode: value });
      if (key === "rename from" || key === "copy from") {
        file.status = key === "rename from" ? "renamed" : "copied";
        file.oldPath = unquote(value);
      }
      if (key === "rename to" || key === "copy to") file.path = unquote(value);
    }

    if (lines[at] === "GIT binary patch") {
      file.isBinary = true;
      while (at < lines.length && !lines[at]!.startsWith("diff --git ")) at++;
      continue;
    }
    while (lines[at]?.startsWith("@@ ")) {
      const heading = lines[at]!;
      const [, from, fromCount = "1", to, toCount = "1"] =
        heading.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/) ?? fail();
      at++;
      let [before, after] = [Number(from), Number(to)];
      // Counted, because a line of the file can look like any other line of a patch.
      let [left, right] = [Number(fromCount), Number(toCount)];
      const hunk: Hunk = { heading, lines: [] };
      file.hunks.push(hunk);
      while (left > 0 || right > 0 || lines[at]?.startsWith("\\ ")) {
        const line = lines[at] ?? fail();
        const [sign, text] = [line[0], line.slice(1)];
        const last = hunk.lines.at(-1);
        if (sign === "\\" && last) last.isCutOff = true;
        else if (sign === " ")
          hunk.lines.push({
            ...{ kind: "same", text, isCutOff: false },
            ...{ before: before++, after: after++ },
          });
        else if (sign === "+")
          hunk.lines.push({
            ...{ kind: "added", text, isCutOff: false },
            ...{ before: null, after: after++ },
          });
        else if (sign === "-")
          hunk.lines.push({
            ...{ kind: "removed", text, isCutOff: false },
            ...{ before: before++, after: null },
          });
        else fail();
        if (sign === " " || sign === "-") left--;
        if (sign === " " || sign === "+") right--;
        if (sign === "+") file.added++;
        if (sign === "-") file.removed++;
        at++;
      }
      if (left || right) fail();
    }
  }
  return files;
}

/** Whether a file seems to hold tests, going by its name and folder. */
export const isTest = (path: string): boolean =>
  /(^|[/._-])(tests?|specs?|__tests__|e2e)([/._-]|$)/i.test(path) ||
  /(Tests?|Spec)\.\w+$/.test(path);

/**
 * Tests that were changed or removed come first, because work can seem right only for that reason. The
 * rest stays in the order that Git gave it.
 */
export function testsFirst(files: FileChange[]): FileChange[] {
  const isTouched = ({ status, oldPath }: FileChange) =>
    status !== "new" && status !== "copied" && isTest(oldPath);
  return [
    ...files.filter(isTouched),
    ...files.filter((file) => !isTouched(file)),
  ];
}
