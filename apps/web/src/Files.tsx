import { lazy, Suspense, useEffect, useRef, useState } from "react";
import {
  lookOf,
  MAX_FILE,
  sizeName,
  tidyName,
  type FileRef,
} from "@buildmoot/shared";
import { api, messageOf } from "./api.ts";
import { useSession } from "./context.ts";
import { newest, openComments, type SessionFile } from "./files.ts";
import { Icon } from "./icons.tsx";
import { follow, sessionPath } from "./navigation.ts";
import { Action, plural, Time } from "./ui.tsx";

/** Brings the editor, which is large, only when someone opens a file. */
const FilePage = lazy(() => import("./FilePage.tsx"));

/** A file that someone chose and that is not sent yet. */
interface Picked {
  /** Also the key of the upload, so that a second try does not make a second file. */
  id: string;
  file: File;
  /** Once it is in the session. */
  ref?: FileRef;
}

export const contentUrl = (
  sessionId: string,
  fileId: string,
  options: { version?: number; show?: boolean } = {},
) => {
  const query = new URLSearchParams(
    Object.entries(options).map(([name, value]) => [name, String(value)]),
  );
  return `/api/sessions/${sessionId}/files/${fileId}/content?${query}`;
};

/** The files that go with what someone is writing. */
export function useAttachments() {
  const [picked, setPicked] = useState<Picked[]>([]);
  const [problem, setProblem] = useState("");
  return {
    ...{ picked, problem },
    add: (files: Iterable<File>) => {
      const all = [...files];
      const large = all.filter((f) => f.size > MAX_FILE);
      setProblem(
        large.length
          ? `${large.map((f) => `“${f.name}”`).join(", ")} ${large.length > 1 ? "are" : "is"} larger than ${sizeName(MAX_FILE)}.`
          : "",
      );
      const news = all
        .filter((f) => f.size <= MAX_FILE)
        .map((file) => ({ id: crypto.randomUUID(), file }));
      setPicked((now) => [...now, ...news]);
    },
    remove: (id: string) => setPicked((now) => now.filter((p) => p.id !== id)),
    clear: () => setPicked([]),
    /**
     * Puts them into a session, and throws if one does not get there. `isAttached` if a message with
     * them follows.
     */
    upload: async (sessionId: string, isAttached: boolean) => {
      const files: FileRef[] = [];
      for (const one of picked) {
        const query = new URLSearchParams({
          ...{ key: one.id, name: tidyName(one.file.name) },
          attached: String(isAttached),
        });
        const path = `/api/sessions/${sessionId}/files?${query}`;
        one.ref ??= await api<FileRef>("POST", path, one.file).catch(
          (error) => {
            throw new Error(`“${one.file.name}”: ${messageOf(error)}`);
          },
        );
        files.push(one.ref);
      }
      return files;
    },
  };
}
export type Attachments = ReturnType<typeof useAttachments>;

/** Takes pasted files, such as a picture of the screen. */
export const pasteInto =
  ({ add }: Pick<Attachments, "add">) =>
  (e: React.ClipboardEvent) => {
    const { files, types } = e.clipboardData;
    // Office programs add a picture to the text that people copy.
    if (!files.length || types.includes("text/plain")) return;
    e.preventDefault();
    add(files);
  };

/** Takes files that are dropped anywhere in the element around `inside` that `around` describes. */
export function useDrop(
  inside: React.RefObject<HTMLElement | null>,
  around: string,
  onFiles: (files: FileList) => void,
) {
  const latest = useRef(onFiles);
  latest.current = onFiles;
  useEffect(() => {
    const area = inside.current?.closest<HTMLElement>(around);
    if (!area) return;
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files");
    const over = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      area.toggleAttribute("data-drop", area.contains(e.target as Node));
    };
    const end = () => area.removeAttribute("data-drop");
    // Listens on the whole page, where the browser would otherwise open the file and leave Buildmoot.
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      end();
      if (area.contains(e.target as Node) && e.dataTransfer!.files.length)
        latest.current(e.dataTransfer!.files);
    };
    const leave = (e: DragEvent) => {
      if (!e.relatedTarget) end();
    };
    addEventListener("dragover", over);
    addEventListener("drop", drop);
    addEventListener("dragleave", leave);
    return () => {
      removeEventListener("dragover", over);
      removeEventListener("drop", drop);
      removeEventListener("dragleave", leave);
    };
  }, [around]);
}

interface PickerProps {
  children?: React.ReactNode;
  label: string;
  look?: "plain" | "ghost";
  onFiles: (files: FileList) => unknown;
  isSingle?: boolean;
}
/** A button that lets people choose files on their computer. */
export function FilePicker(props: PickerProps) {
  const { children, label, look = "plain", onFiles, isSingle } = props;
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <Action
        icon="clip"
        look={look}
        aria-label={children ? undefined : label}
        title={label}
        onClick={() => input.current?.click()}
      >
        {children}
      </Action>
      <input
        ref={input}
        type="file"
        hidden
        multiple={!isSingle}
        aria-label={label}
        onChange={async (e) => {
          const { currentTarget } = e;
          if (currentTarget.files?.length) await onFiles(currentTarget.files);
          currentTarget.value = ""; // so that the same file can be chosen again
        }}
      />
    </>
  );
}

/** What will go with the message. */
export function PickedFiles({ picked, problem, remove }: Attachments) {
  return (
    <>
      {picked.length > 0 && (
        <ul className="chips" aria-label="Attached files">
          {picked.map(({ id, file }) => (
            <li key={id} className="chip">
              <Icon name="file" />
              <span className="name">{file.name}</span>
              <span className="help">{sizeName(file.size)}</span>
              <Action
                icon="close"
                look="ghost"
                aria-label={`Remove ${file.name}`}
                onClick={() => remove(id)}
              />
            </li>
          ))}
        </ul>
      )}
      {problem && (
        <p role="alert" className="help">
          {problem}
        </p>
      )}
    </>
  );
}

/** Links to the files that came with a message, or that a run made. */
export function FileChips({ files }: { files: FileRef[] }) {
  const { details, files: all } = useSession();
  const shown = files.flatMap(({ fileId, version }) => {
    const file = all.get(fileId);
    return file ? [{ file, version }] : [];
  });
  if (!shown.length) return null;
  const pictures = shown.filter(
    ({ file }) => lookOf(file.name, file.isText) === "image" && !file.removedBy,
  );
  const path = (file: SessionFile, version: number) =>
    sessionPath(details.id, {
      ...{ name: "file", id: file.id },
      // Shows what is different, if there is something to compare it with.
      ...(version > 1 && { version }),
    });
  return (
    <>
      <ul className="chips" aria-label="Files">
        {shown.map(({ file, version }) => (
          <li key={`${file.id} ${version}`}>
            <a className="chip" {...follow(path(file, version))}>
              <Icon name="file" />
              <span className="name">{file.name}</span>
              {version > 1 && <span className="help">Version {version}</span>}
            </a>
          </li>
        ))}
      </ul>
      {pictures.map(({ file, version }) => (
        <a
          key={file.id}
          {...follow(path(file, version))}
          className="small-picture"
        >
          <img
            src={contentUrl(details.id, file.id, { version, show: true })}
            alt={file.name}
          />
        </a>
      ))}
    </>
  );
}

/** Everything that people and agents put into the session. */
export function Files() {
  const { details, files, nameOf, fail, canWork } = useSession();
  const all = [...files.values()].filter((f) => !f.removedBy);
  const box = useRef<HTMLDivElement>(null);
  const add = async (list: Iterable<File>) => {
    for (const file of list) {
      const query = new URLSearchParams({
        ...{ key: crypto.randomUUID(), name: tidyName(file.name) },
      });
      try {
        if (file.size > MAX_FILE)
          throw new Error(`It is larger than ${sizeName(MAX_FILE)}.`);
        await api("POST", `/api/sessions/${details.id}/files?${query}`, file);
      } catch (error) {
        fail(`“${file.name}”: ${messageOf(error)}`);
      }
    }
  };
  useDrop(box, ".panel-body", canWork ? add : () => {});
  return (
    <div className="stack" ref={box}>
      {all.length === 0 && (
        <div className="empty">
          <h2>No files yet</h2>
          <p>
            {canWork
              ? "Ask an agent for a document, or add files of your own. Everyone in the session can read and download them, and agents can use them."
              : "Documents and other files of this session will be listed here."}
          </p>
        </div>
      )}
      {all.length > 0 && (
        <ul className="task-list file-list" aria-label="Files">
          {all.map((file) => {
            const { by, at, size, version } = newest(file);
            const open = openComments(file).length;
            return (
              <li key={file.id}>
                <a
                  {...follow(
                    sessionPath(details.id, { name: "file", id: file.id }),
                  )}
                >
                  <Icon name="file" />
                  <span className="title">
                    <span>{file.name}</span>
                    <span className="help">
                      {version > 1 ? `Version ${version} by` : "Added by"}{" "}
                      {nameOf(by)}, <Time at={at} /> · {sizeName(size)}
                    </span>
                  </span>
                  {open > 0 && (
                    <span
                      className="count"
                      title={plural(open, "open comment")}
                    >
                      {open}
                    </span>
                  )}
                </a>
              </li>
            );
          })}
        </ul>
      )}
      {canWork && (
        <div className="buttons">
          <FilePicker label="Add files from your computer" onFiles={add}>
            Add files
          </FilePicker>
          <NewDocument onAdd={(file) => add([file])} />
        </div>
      )}
    </div>
  );
}

/** Starts an empty document that people can write together. */
function NewDocument({ onAdd }: { onAdd: (file: File) => Promise<void> }) {
  const [isOpen, setOpen] = useState(false);
  const [name, setName] = useState("");
  if (!isOpen)
    return (
      <Action icon="plus" onClick={() => setOpen(true)}>
        New document
      </Action>
    );
  return (
    <form
      className="inline"
      onSubmit={async (e) => {
        e.preventDefault();
        const file = /\.\w+$/.test(name.trim()) ? name.trim() : `${name}.md`;
        await onAdd(new File([], file));
        setName("");
        setOpen(false);
      }}
    >
      <label>
        Name
        <input
          autoFocus
          required
          value={name}
          maxLength={150}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && setOpen(false)}
        />
      </label>
      <button className="button primary" disabled={!name.trim()}>
        Add
      </button>
    </form>
  );
}

/** One file, or why it cannot be shown. */
export function OneFile({ id, version }: { id: string; version?: number }) {
  const { files, details, nameOf } = useSession();
  const file = files.get(id);
  if (file && !file.removedBy)
    return (
      <Suspense fallback={<p className="help">Loading…</p>}>
        <FilePage file={file} version={version} />
      </Suspense>
    );
  return (
    <div className="stack">
      <a
        {...follow(sessionPath(details.id, { name: "files" }))}
        className="back-link"
      >
        All files
      </a>
      <p className="empty">
        {file
          ? `${nameOf(file.removedBy)} removed “${file.name}”.`
          : "This file is not there."}
      </p>
    </div>
  );
}
