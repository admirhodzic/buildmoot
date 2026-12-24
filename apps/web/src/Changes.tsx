import { Fragment, useEffect, useState } from "react";
import { messageOf } from "./api.ts";
import type { Run } from "./conversation.ts";
import { readPatch, type FileChange, type Line } from "./patch.ts";

/** More lines than this in one file, or in all files together, are only shown when asked for. */
const MAX_LINES = 1000;
const MAX_OPEN = 300;

const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

interface ChangesProps {
  sessionId: string;
  run: Run;
  startsOpen: boolean;
}

/** The code as the run has it now or left it, compared with where the session's code started. */
export function Changes({ sessionId, run, startsOpen }: ChangesProps) {
  const { changes, end } = run;
  const [choice, setChoice] = useState<boolean | null>(null);
  const isOpen = choice ?? startsOpen;
  const url = `/api/sessions/${sessionId}/runs/${run.runId}/changes`;
  const hasFiles = changes !== undefined && changes.files > 0;
  const { files, problem } = usePatch(url, isOpen && hasFiles, changes);
  if (!changes) return null;
  if (!hasFiles) return end ? <p>No files are changed.</p> : null;
  const note = !end
    ? ", so far"
    : end.status === "done"
      ? ""
      : end.changes
        ? ", unfinished"
        : ", as last seen before the run ended";
  const isSmall =
    changes.added + changes.removed <= MAX_OPEN && changes.files <= 20;
  return (
    <details
      open={isOpen}
      onToggle={(e) => {
        const { open } = e.currentTarget;
        if (open !== isOpen) setChoice(open);
      }}
    >
      <summary>
        {plural(changes.files, "changed file", "changed files")}
        {` (${plural(changes.added, "line", "lines")} added, ${changes.removed} removed)`}
        {note}
      </summary>
      {problem && <p role="alert">{problem}</p>}
      {files?.map((file) => (
        <File
          key={`${file.status} ${file.path}`}
          file={file}
          startsOpen={isSmall}
        />
      ))}
      <p className="help">
        Compared with the starting commit{" "}
        {run.commit && <code>{run.commit.slice(0, 7)}</code>}.{" "}
        <a href={url} download>
          Download as a Git patch
        </a>
      </p>
    </details>
  );
}

/** Loads the patch, and loads it again when `version` changes. Shows the last one until then. */
function usePatch(url: string, isNeeded: boolean, version: unknown) {
  const [files, setFiles] = useState<FileChange[] | null>(null);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    if (!isNeeded) return;
    const leaving = new AbortController();
    const load = async () => {
      const { signal } = leaving;
      const r = await fetch(url, { cache: "no-store", signal });
      if (!r.ok) throw new Error("The changes could not be loaded.");
      const text = await r.text();
      setFiles(readPatch(text));
      setProblem("");
    };
    load().catch((error) => {
      if (leaving.signal.aborted) return;
      setProblem(
        `${messageOf(error)} You can still download the changes and look at them in Git.`,
      );
    });
    return () => leaving.abort();
  }, [url, isNeeded, version]);
  return { files, problem };
}

const STATUS = {
  changed: "",
  new: "New",
  deleted: "Deleted",
  renamed: "Renamed",
  copied: "Copied",
};
const MODES: Record<string, string> = {
  "100644": "an ordinary file",
  "100755": "a program",
  "120000": "a link",
  "160000": "another repository",
};
const kindOf = (mode: string) => MODES[mode] ?? `mode ${mode}`;

/** What to know about a file besides its lines. */
function notesOn(file: FileChange): string[] {
  const { status, oldMode, mode, isBinary, hunks } = file;
  const notes: string[] = [];
  if (oldMode && mode)
    notes.push(`Was ${kindOf(oldMode)}, now ${kindOf(mode)}.`);
  else if (mode && mode !== "100644") notes.push(`This is ${kindOf(mode)}.`);
  if (isBinary) notes.push("Not text, so its contents are not shown.");
  else if (!hunks.length && !notes.length)
    notes.push(
      status === "new" || status === "deleted"
        ? "The file is empty."
        : "The contents are the same.",
    );
  return notes;
}

function File({ file, startsOpen }: { file: FileChange; startsOpen: boolean }) {
  const [choice, setChoice] = useState<boolean | null>(null);
  const [showsAll, setShowsAll] = useState(false);
  const isOpen = choice ?? startsOpen;
  const { status, path, oldPath, added, removed, hunks } = file;
  // Windows line endings only matter where a file has both kinds.
  const all = hunks.flatMap((h) => h.lines);
  const hidesReturns = all.every((l) => l.text.endsWith("\r") || l.isCutOff);
  let left = showsAll ? Infinity : MAX_LINES;
  return (
    <details
      className="file"
      open={isOpen}
      onToggle={(e) => {
        const { open } = e.currentTarget;
        if (open !== isOpen) setChoice(open);
      }}
    >
      <summary>
        {STATUS[status] && <strong>{STATUS[status]} </strong>}
        <code>
          {path !== oldPath && (
            <>
              <Visible text={oldPath} /> →{" "}
            </>
          )}
          <Visible text={path} />
        </code>{" "}
        {!file.isBinary && (
          <>
            <span className="added" aria-label={`${added} lines added`}>
              +{added}
            </span>{" "}
            <span className="removed" aria-label={`${removed} removed`}>
              −{removed}
            </span>
          </>
        )}
      </summary>
      {isOpen && (
        <>
          {notesOn(file).map((note) => (
            <p key={note} className="help">
              {note}
            </p>
          ))}
          {hunks.length > 0 && (
            <div className="diff" tabIndex={0} role="region" aria-label={path}>
              <table>
                <tbody>
                  {hunks.map((hunk) => {
                    if (left <= 0) return null;
                    const lines = hunk.lines.slice(0, left);
                    left -= lines.length;
                    return (
                      <Fragment key={hunk.heading}>
                        <tr className="hunk">
                          <td colSpan={4}>
                            <Visible text={hunk.heading} />
                          </td>
                        </tr>
                        {lines.map((line, i) => (
                          <Row
                            key={i}
                            line={line}
                            hidesReturns={hidesReturns}
                          />
                        ))}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {all.length > MAX_LINES && !showsAll && (
            <button onClick={() => setShowsAll(true)}>
              Show all {all.length} lines
            </button>
          )}
        </>
      )}
    </details>
  );
}

const SIGNS = { same: " ", added: "+", removed: "-" };

function Row({ line, hidesReturns }: { line: Line; hidesReturns: boolean }) {
  const { kind, text, before, after, isCutOff } = line;
  return (
    <tr className={kind}>
      <td className="number">{before}</td>
      <td className="number">{after}</td>
      <td className="sign">{SIGNS[kind]}</td>
      <td>
        <Visible text={hidesReturns ? text.replace(/\r$/, "") : text} />
        {isCutOff && <span className="hidden-character"> no line break</span>}
      </td>
    </tr>
  );
}

/**
 * Characters that are invisible, or that change the order in which text appears, get a visible name.
 * Without that, code could look different from what it does.
 */
const HIDDEN =
  /([\u0000-\u0008\u000a-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0]|[\u{e0000}-\u{e007f}])/u;

function Visible({ text }: { text: string }) {
  if (!HIDDEN.test(text)) return text;
  return text.split(HIDDEN).map((part, i) =>
    i % 2 ? (
      <span key={i} className="hidden-character">
        {part === "\r"
          ? "CR"
          : `U+${part.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`}
      </span>
    ) : (
      part
    ),
  );
}
