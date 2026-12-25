import { Fragment, useEffect, useState } from "react";
import type { ChangeCount } from "@buildmoot/shared";
import { messageOf } from "./api.ts";
import { useSession } from "./context.ts";
import type { Run } from "./conversation.ts";
import {
  isTest,
  readPatch,
  testsFirst,
  type FileChange,
  type Line,
} from "./patch.ts";
import { Action, plural } from "./ui.tsx";

/** More lines than this in one file, or in all files together, are only shown when asked for. */
const MAX_LINES = 1000;
const MAX_OPEN = 300;

/** Such as "2 files +10 −3". */
export const Diffstat = ({
  changes: { files, added, removed },
}: {
  changes: ChangeCount;
}) => (
  <span className="diffstat">
    {plural(files, "file")}{" "}
    <span className="added" aria-label={`${plural(added, "line")} added`}>
      +{added}
    </span>{" "}
    <span className="removed" aria-label={`${removed} removed`}>
      −{removed}
    </span>
  </span>
);

interface ChangesProps {
  run: Run;
  startsClosed?: boolean;
}

/** What a run changed. For improved work, first only what is different from the version before. */
export function Changes({ run, startsClosed = false }: ChangesProps) {
  const { details } = useSession();
  const { changes, end, conflicts } = run;
  const since = end?.since;
  const [showsAll, setShowsAll] = useState(false);
  if (!changes) return null;
  if (!changes.files && !since?.files)
    return end ? <p className="help">No files are changed.</p> : null;
  const onlySince = since !== undefined && !showsAll;
  const url = `/api/sessions/${details.id}/runs/${run.runId}/changes`;
  const note = !end
    ? "So far, while the agent works."
    : end.status === "done"
      ? null
      : end.changes
        ? "Unfinished."
        : "As last seen before the run ended.";
  return (
    <section className="stack">
      <div className="row">
        <h3>Changes</h3>
        <Diffstat changes={onlySince ? since : changes} />
      </div>
      {since && (
        <div className="segments" role="group" aria-label="Which changes">
          <button aria-pressed={onlySince} onClick={() => setShowsAll(false)}>
            {conflicts.length
              ? "How the conflict was resolved"
              : "Since the last version"}
          </button>
          <button aria-pressed={!onlySince} onClick={() => setShowsAll(true)}>
            All of this task
          </button>
        </div>
      )}
      {note && <p className="help">{note}</p>}
      {onlySince && !since.files ? (
        <p className="help">Nothing is different from the last version.</p>
      ) : (
        <Patch
          key={String(onlySince)}
          url={onlySince ? `${url}?only=since` : url}
          changes={onlySince ? since : changes}
          commit={onlySince ? undefined : run.commit}
          startsClosed={startsClosed}
        />
      )}
    </section>
  );
}

interface PatchProps {
  url: string;
  changes: ChangeCount;
  /** What it is compared with, if that is only a commit. */
  commit?: string;
  startsClosed?: boolean;
}

/** The files of a patch, with tests that were changed or removed at the top. */
export function Patch({ url, changes, commit, startsClosed }: PatchProps) {
  const [isOpen, setOpen] = useState(!startsClosed);
  const { files, problem } = usePatch(url, isOpen, changes);
  if (!isOpen)
    return (
      <div className="buttons">
        <Action onClick={() => setOpen(true)}>Show the changes</Action>
      </div>
    );
  const isSmall =
    changes.added + changes.removed <= MAX_OPEN && changes.files <= 20;
  const list = files && testsFirst(files);
  const touched = list?.filter(
    (f) => isTest(f.oldPath) && f.status !== "new" && f.status !== "copied",
  ).length;
  return (
    <div className="patch">
      {problem && <p role="alert">{problem}</p>}
      {!files && !problem && <p className="help">Loading the changes…</p>}
      {Boolean(touched) && (
        <p className="note" data-tone="ask">
          {plural(touched!, "existing test file")}{" "}
          {touched === 1 ? "was" : "were"} changed or removed. Look at{" "}
          {touched === 1 ? "it" : "them"} first.
        </p>
      )}
      {list?.map((file) => (
        <File
          key={`${file.status} ${file.path}`}
          file={file}
          startsOpen={isSmall}
        />
      ))}
      <p className="help">
        {commit && (
          <>
            Based on commit <code>{commit.slice(0, 7)}</code>.{" "}
          </>
        )}
        <a href={url} download>
          Download as a Git patch
        </a>
      </p>
    </div>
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
        <code>
          {path !== oldPath && (
            <>
              <Visible text={oldPath} /> →{" "}
            </>
          )}
          <Visible text={path} />
        </code>
        {STATUS[status] && <span className="kind">{STATUS[status]}</span>}
        {!file.isBinary && (
          <span className="diffstat">
            <span className="added" aria-label={`${added} lines added`}>
              +{added}
            </span>{" "}
            <span className="removed" aria-label={`${removed} removed`}>
              −{removed}
            </span>
          </span>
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
            <button className="link" onClick={() => setShowsAll(true)}>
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
