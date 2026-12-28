import { useEffect, useMemo, useRef, useState } from "react";
import { lookOf, MAX_FILE, sizeName } from "@buildmoot/shared";
import { diffWordsWithSpace } from "diff";
import { api, Explained, messageOf, NotFound } from "./api.ts";
import { useSession } from "./context.ts";
import { Editor } from "./Editor.tsx";
import {
  commentsTask,
  newest,
  openComments,
  type FileComment,
  type FileVersion,
  type SessionFile,
} from "./files.ts";
import { contentUrl, FilePicker } from "./Files.tsx";
import { heedNetwork } from "./live.ts";
import {
  openText,
  Refused,
  type LiveText,
  type TextState,
} from "./livetext.ts";
import { follow, sessionPath } from "./navigation.ts";
import { ProjectChoice } from "./Sessions.tsx";
import { Document } from "./Text.tsx";
import {
  Action,
  confirmed,
  LongText,
  Menu,
  plural,
  Time,
  useMedia,
} from "./ui.tsx";

type Way = "read" | "edit";
const allOf = new Intl.ListFormat("en");

interface FilePageProps {
  file: SessionFile;
  /** Set to look at one version and what it changed. */
  version?: number;
}

/** One file: to read, to edit together, and to talk about. */
export default function FilePage({ file, version }: FilePageProps) {
  const { details, send, show, fail, canWork } = useSession();
  const { id, name, isText } = file;
  const look = lookOf(name, isText);
  const canRead = look !== "text";
  const isEmpty = newest(file).size === 0;
  const [picked, setWay] = useState<Way>(
    isText && (!canRead || isEmpty) ? "edit" : "read",
  );
  // Without a nicer way to show it, a viewer sees the text itself and cannot change it.
  const way = canWork ? picked : canRead ? "read" : "edit";
  const [quote, setQuote] = useState("");
  const path = `/api/sessions/${details.id}/files/${id}`;
  const replace = async (files: FileList) => {
    const [content] = files;
    try {
      if (content!.size > MAX_FILE)
        throw new Error(`It is larger than ${sizeName(MAX_FILE)}.`);
      const key = crypto.randomUUID();
      await api("POST", `${path}/versions?key=${key}`, content);
    } catch (error) {
      fail(`“${content!.name}”: ${messageOf(error)}`);
    }
  };
  const remove = async () => {
    const question = {
      title: `Remove “${name}”?`,
      text: "It disappears for everyone in this session, and agents do not get it any more.",
      action: "Remove",
    };
    if ((await confirmed(question)) && (await send(`files/${id}/remove`)))
      show({ name: "files" });
  };
  const choose = (next: Way) => {
    setWay(next);
    if (version) show({ name: "file", id });
  };
  return (
    <article className="stack file-page">
      <div className="row">
        <a
          {...follow(sessionPath(details.id, { name: "files" }))}
          className="back-link"
        >
          All files
        </a>
        <div className="buttons">
          <a
            className="button plain"
            href={contentUrl(details.id, id)}
            download
          >
            Download
          </a>
          {canWork && (
            <Menu label="More about this file">
              {isText && (
                <button onClick={() => void send(`files/${id}/keep`)}>
                  Save a version now
                </button>
              )}
              <button className="danger" onClick={() => void remove()}>
                Remove
              </button>
            </Menu>
          )}
        </div>
      </div>
      <h2>{name}</h2>
      <div className="row">
        <div className="segments" role="group" aria-label="How to show it">
          {canRead && (
            <button
              aria-pressed={!version && way === "read"}
              onClick={() => choose("read")}
            >
              Read
            </button>
          )}
          {isText && (canWork || !canRead) && (
            <button
              aria-pressed={!version && way === "edit"}
              onClick={() => choose("edit")}
            >
              {canWork ? "Edit" : "Read"}
            </button>
          )}
          <button
            aria-pressed={Boolean(version)}
            onClick={() =>
              show({ name: "file", id, version: newest(file).version })
            }
          >
            {plural(file.versions.length, "version")}
          </button>
        </div>
      </div>
      {version ? (
        <Versions file={file} version={version} />
      ) : isText ? (
        <TextView key={id} {...{ file, way, look }} onQuote={setQuote} />
      ) : (
        <Shown file={file} look={look} />
      )}
      {!isText && !version && canWork && (
        <div className="buttons">
          <FilePicker isSingle label="Upload a new version" onFiles={replace}>
            Upload a new version
          </FilePicker>
        </div>
      )}
      <Comments {...{ file, quote }} onQuoted={() => setQuote("")} />
    </article>
  );
}

/** A file that people cannot edit here. */
function Shown({ file, look }: { file: SessionFile; look: string }) {
  const { details } = useSession();
  const { version } = newest(file);
  const url = contentUrl(details.id, file.id, { version, show: true });
  if (look === "image")
    return <img className="picture" src={url} alt={file.name} />;
  return (
    <p className="empty">
      {look === "pdf" ? (
        <a href={url} target="_blank" rel="noreferrer">
          Open this PDF
        </a>
      ) : (
        "This kind of file cannot be shown here. Download it to open it."
      )}
    </p>
  );
}

const NOTHING: TextState = {
  ...{ isLoaded: false, isConnected: false, isSaved: true, problem: "" },
};

/** The text as everyone has it at this moment. */
function useLiveText(fileId: string) {
  const { details } = useSession();
  const [state, setState] = useState(NOTHING);
  const [live, setLive] = useState<LiveText | null>(null);
  const [text, setText] = useState("");
  const listeners = useRef(new Set<() => void>()).current;
  useEffect(() => {
    const path = `/api/sessions/${details.id}/files/${fileId}`;
    const live = openText({
      connect: (after) =>
        new WebSocket(
          `${location.origin.replace(/^http/, "ws")}${path}/live?after=${after}`,
        ),
      save: async (update) => {
        const body = new Blob([update as Uint8Array<ArrayBuffer>]);
        try {
          await api("POST", `${path}/updates`, body);
        } catch (error) {
          if (error instanceof NotFound || error instanceof Explained)
            throw new Refused(error.message);
          throw error;
        }
      },
      onChange: setState,
      onCursors: () => listeners.forEach((listener) => listener()),
    });
    const ignoreNetwork = heedNetwork(live);
    const read = () => setText(live.text.toString());
    live.text.observe(read);
    const warn = (e: BeforeUnloadEvent) => {
      if (!live.hasUnsent()) return;
      void live.flush();
      e.preventDefault();
    };
    addEventListener("beforeunload", warn);
    setLive(live);
    return () => {
      ignoreNetwork();
      removeEventListener("beforeunload", warn);
      live.text.unobserve(read);
      live.close();
    };
  }, [details.id, fileId]);
  const onMoved = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  return { live, state, text, onMoved };
}

interface TextViewProps {
  file: SessionFile;
  way: Way;
  look: string;
  /** Hears which part someone has selected. */
  onQuote: (quote: string) => void;
}

function TextView({ file, way, look, onQuote }: TextViewProps) {
  const { nameOf, canWork } = useSession();
  const { live, state, text, onMoved } = useLiveText(file.id);
  const { isLoaded, isConnected, isSaved, problem } = state;
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (way !== "read") return;
    const read = () => {
      const selection = getSelection();
      const node = selection?.anchorNode;
      // Other places on the page keep what was selected here, such as the field for a comment.
      if (node && box.current?.contains(node)) onQuote(String(selection));
    };
    document.addEventListener("selectionchange", read);
    return () => document.removeEventListener("selectionchange", read);
  }, [way]);
  if (!live || !isLoaded) return <p className="help">Loading…</p>;
  return (
    <div className="stack">
      {way === "read" ? (
        <div ref={box}>
          {look === "html" ? (
            <Page file={file} text={text} />
          ) : text.trim() ? (
            <Document text={text} />
          ) : (
            <p className="empty">
              This document is empty.{canWork && " Press Edit to write."}
            </p>
          )}
        </div>
      ) : (
        <>
          <Editor
            {...{ live, nameOf, onMoved }}
            label={file.name}
            onSelect={onQuote}
            isReadOnly={!canWork}
          />
          {!canWork && isSaved ? null : problem ? (
            <p role="alert">{problem}</p>
          ) : (
            <p role="status" className="help">
              {!isConnected
                ? "Not connected. Keep this page open, and what you type is saved later."
                : isSaved
                  ? "Everything is saved. Others see it at once."
                  : "Saving…"}
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** A web page. It has no scripts and gets nothing from the internet, so it can do no harm. */
function Page({ file, text }: { file: SessionFile; text: string }) {
  const { details } = useSession();
  const url = contentUrl(details.id, file.id, { show: true });
  const [count, setCount] = useState(0);
  const shown = useRef(text);
  useEffect(() => {
    if (shown.current === text) return;
    const timer = setTimeout(() => {
      shown.current = text;
      setCount((n) => n + 1);
    }, 1000);
    return () => clearTimeout(timer);
  }, [text]);
  return (
    <iframe
      key={count}
      className="web-page"
      sandbox=""
      src={url}
      title={file.name}
    />
  );
}

/** All versions, and what the chosen one changed. */
function Versions({ file, version }: { file: SessionFile; version: number }) {
  const { details, nameOf, send, show, canWork } = useSession();
  const { id, isText, versions } = file;
  const chosen = versions.find((v) => v.version === version);
  const isNewest = version === newest(file).version;
  const whoMade = ({ by, editors, restores }: FileVersion) =>
    `${allOf.format((editors.length ? editors : [by]).map(nameOf))}${restores ? ` brought back version ${restores}` : ""}`;
  return (
    <div className="stack">
      <label>
        Version
        <select
          value={version}
          onChange={(e) =>
            show({ name: "file", id, version: Number(e.target.value) })
          }
        >
          {!chosen && <option value={version}>{version}</option>}
          {versions.toReversed().map((v) => (
            <option key={v.version} value={v.version}>
              {v.version}. {whoMade(v)}, {new Date(v.at).toLocaleString()}
            </option>
          ))}
        </select>
      </label>
      {!chosen && <p className="empty">There is no such version.</p>}
      {chosen && (
        <>
          <div className="buttons">
            {!isNewest && canWork && (
              <Action
                icon="undo"
                onClick={async () => {
                  if (await send(`files/${id}/restore`, { version }))
                    show({ name: "file", id });
                }}
              >
                Bring back this version
              </Action>
            )}
            <a
              className="button ghost"
              href={contentUrl(details.id, id, { version })}
              download
            >
              Download version {version}
            </a>
          </div>
          {isText ? (
            <Difference key={version} file={file} version={version} />
          ) : (
            lookOf(file.name, isText) === "image" && (
              <img
                className="picture"
                src={contentUrl(details.id, id, { version, show: true })}
                alt={`${file.name}, version ${version}`}
              />
            )
          )}
        </>
      )}
    </div>
  );
}

interface Part {
  value: string;
  added?: boolean;
  removed?: boolean;
}

/** What one version changed, word by word. */
function Difference({ file, version }: { file: SessionFile; version: number }) {
  const { details } = useSession();
  const [texts, setTexts] = useState<[string, string]>();
  const [problem, setProblem] = useState("");
  useEffect(() => {
    let isOver = false;
    const load = async (version: number) => {
      if (!version) return "";
      const r = await fetch(contentUrl(details.id, file.id, { version }));
      if (!r.ok) throw new Error("This version could not be loaded.");
      return r.text();
    };
    Promise.all([load(version - 1), load(version)]).then(
      (texts) => isOver || setTexts(texts),
      (error) => isOver || setProblem(messageOf(error)),
    );
    return () => void (isOver = true);
  }, [details.id, file.id, version]);
  const parts = useMemo((): Part[] => {
    if (!texts) return [];
    const [before, after] = texts;
    if (!before) return [{ value: after }];
    return (
      diffWordsWithSpace(before, after, { timeout: 1000 }) ?? [
        { value: before, removed: true },
        { value: after, added: true },
      ]
    );
  }, [texts]);
  if (problem) return <p role="alert">{problem}</p>;
  if (!texts) return <p className="help">Loading…</p>;
  const hasChanges = parts.some((p) => p.added || p.removed);
  return (
    <>
      <p className="help">
        {hasChanges
          ? `What is different from version ${version - 1}:`
          : version > 1 && "The text is the same as in the version before."}
      </p>
      <div className="difference" tabIndex={0} role="region" aria-label="Text">
        {parts.map(({ value, added, removed }, i) =>
          added ? (
            <ins key={i}>{value}</ins>
          ) : removed ? (
            <del key={i}>{value}</del>
          ) : (
            <Same
              key={i}
              text={value}
              {...{ isFirst: i === 0, isLast: i === parts.length - 1 }}
              isWhole={!hasChanges}
            />
          ),
        )}
      </div>
    </>
  );
}

/** Text that did not change. Of a long one only what is next to a change is shown at first. */
function Same(props: {
  text: string;
  isFirst: boolean;
  isLast: boolean;
  isWhole: boolean;
}) {
  const { text, isFirst, isLast, isWhole } = props;
  const [isOpen, setOpen] = useState(isWhole);
  const NEAR = 300;
  if (isOpen || text.length < 3 * NEAR) return text;
  return (
    <>
      {!isFirst && text.slice(0, NEAR).toWellFormed()}
      <button className="link gap" onClick={() => setOpen(true)}>
        Show {plural(text.split("\n").length, "line")} that did not change
      </button>
      {!isLast && text.slice(-NEAR).toWellFormed()}
    </>
  );
}

interface CommentsProps {
  file: SessionFile;
  /** What is selected in the text. */
  quote: string;
  onQuoted: () => void;
}

/** What people say about the file, and a way to give that to an agent. */
function Comments({ file, quote, onQuoted }: CommentsProps) {
  const { send, canWork } = useSession();
  const [text, setText] = useState("");
  const open = openComments(file);
  const resolved = file.comments.filter((c) => c.resolvedBy);
  const about = quote.trim().slice(0, 500).toWellFormed();
  const submit = async () => {
    const { version } = newest(file);
    const comment = { version, quote: about, text };
    if (!(await send(`files/${file.id}/comments`, comment))) return;
    setText("");
    onQuoted();
  };
  return (
    <section className="stack comments">
      <h3>Comments</h3>
      {open.length > 0 && (
        <ul className="findings">
          {open.map((comment) => (
            <Comment key={comment.id} comment={comment} />
          ))}
        </ul>
      )}
      {canWork && open.length > 0 && <AskAgent file={file} comments={open} />}
      <form
        className="writer"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) void submit();
        }}
      >
        {about && (
          <blockquote>
            <span>{about}</span>
            <Action
              icon="close"
              look="ghost"
              aria-label="Do not quote this"
              onClick={onQuoted}
            />
          </blockquote>
        )}
        <textarea
          aria-label="Comment"
          placeholder={
            file.isText
              ? "Write a comment. Select a part of the text first to quote it."
              : "Write a comment"
          }
          rows={2}
          maxLength={10_000}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="writer-bar">
          <span className="space" />
          <button className="button primary" disabled={!text.trim()}>
            Comment
          </button>
        </div>
      </form>
      {resolved.length > 0 && (
        <details>
          <summary>{plural(resolved.length, "resolved comment")}</summary>
          <ul className="findings">
            {resolved.map((comment) => (
              <Comment key={comment.id} comment={comment} />
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function Comment({ comment }: { comment: FileComment }) {
  const { nameOf, send, canWork } = useSession();
  const { id, quote, text, by, at, resolvedBy } = comment;
  return (
    <li className="comment" data-state={resolvedBy ? "resolved" : "open"}>
      <div>
        <p className="author">
          <strong>{nameOf(by)}</strong>
          <Time at={at} />
        </p>
        {quote && <blockquote>{quote}</blockquote>}
        <LongText text={text} />
      </div>
      {resolvedBy ? (
        <span className="help">Resolved by {nameOf(resolvedBy)}</span>
      ) : (
        canWork && (
          <Action
            icon="check"
            look="ghost"
            onClick={() => send(`file-comments/${id}/resolve`)}
          >
            Resolve
          </Action>
        )
      )}
    </li>
  );
}

/** Gives the open comments to an agent, which then makes a new version. */
function AskAgent({
  file,
  comments,
}: {
  file: SessionFile;
  comments: FileComment[];
}) {
  const session = useSession();
  const { details, missingFor, project, projects, send, show } = session;
  const isWide = useMedia("(min-width: 70rem)");
  const [agentId, setAgentId] = useState("");
  const { agents } = details;
  const agent =
    agents.find((a) => a.id === agentId) ??
    agents.find((a) => !missingFor(a)) ??
    agents[0];
  if (!agent) return null;
  const obstacle = missingFor(agent);
  const ask = async () => {
    const worked = await send("runs", {
      ...{ projectId: project?.id ?? null, agentId: agent.id },
      task: commentsTask(agent.name, file.name, comments).slice(0, 20_000),
      files: [{ fileId: file.id, version: newest(file).version }],
    });
    if (worked && !isWide) show({ name: "conversation" });
  };
  return (
    <div className="buttons">
      <Action
        icon="play"
        disabled={project === undefined || obstacle !== null}
        onClick={ask}
      >
        Give {plural(comments.length, "comment")} to {agent.name}
      </Action>
      {agents.length > 1 && (
        <select
          aria-label="Agent"
          value={agent.id}
          onChange={(e) => setAgentId(e.target.value)}
        >
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      )}
      {project === undefined && projects.length > 0 && (
        <ProjectChoice
          projects={projects}
          value={undefined}
          onChange={session.setProject}
        />
      )}
      {obstacle && <span className="help">{obstacle}</span>}
    </div>
  );
}
