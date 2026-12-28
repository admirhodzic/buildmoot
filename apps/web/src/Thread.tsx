import { useEffect, useRef } from "react";
import { withoutMentions } from "@buildmoot/shared";
import { useSession } from "./context.ts";
import type { Message, Note, Run } from "./conversation.ts";
import { FileChips } from "./Files.tsx";
import type { FileNote } from "./files.ts";
import { Icon, type IconName } from "./icons.tsx";
import { follow, sessionPath } from "./navigation.ts";
import { nameOf } from "./recipient.ts";
import { RunCard } from "./RunCard.tsx";
import { Avatar, LongText, plural, Time } from "./ui.tsx";

/**
 * Stays at the end while new things arrive, unless the person has scrolled up to read. It begins at the
 * end each time that it is shown.
 */
function useFollowEnd(isShown: boolean, content: unknown) {
  const box = useRef<HTMLDivElement>(null);
  const isAtEnd = useRef(true);
  const wasShown = useRef(false);
  useEffect(() => {
    const { current } = box;
    if (current && isShown && (isAtEnd.current || !wasShown.current))
      current.scrollTop = current.scrollHeight;
    wasShown.current = isShown;
  }, [isShown, content]);
  const onScroll = () => {
    const { scrollHeight, scrollTop, clientHeight } = box.current!;
    isAtEnd.current = scrollTop + clientHeight > scrollHeight - 80;
  };
  return { box, onScroll };
}

/** What people and agents said and did, oldest first. */
export function Thread({ isShown }: { isShown: boolean }) {
  const { conversation, details, name, canWork, nameOf: person } = useSession();
  const { box, onScroll } = useFollowEnd(isShown, conversation);
  const { items } = conversation;
  const goal = details.goal.trim();
  /** The name or the first request can say all of it. */
  const isShownElsewhere =
    goal === name ||
    items.some((item) => item.kind === "run" && item.task.trim() === goal);
  return (
    <div className="thread" ref={box} onScroll={onScroll}>
      {goal && !isShownElsewhere && (
        <div className="goal">
          <strong>Goal</strong>
          <LongText text={goal} />
        </div>
      )}
      {items.length === 0 && (
        <p className="empty">
          Nothing has happened yet. Write to people here
          {canWork &&
            ", or mention an agent to give it a task. You can also attach files, or drop them here"}
          .
        </p>
      )}
      <ol aria-label="Conversation">
        {items.map((item) => (
          <li
            key={item.seq}
            className={
              item.kind === "file" || item.kind === "renamed"
                ? "note"
                : item.kind
            }
          >
            {item.kind === "message" && <Said message={item} />}
            {item.kind === "run" && (
              <>
                <Asked run={item} />
                <RunCard run={item} />
              </>
            )}
            {item.kind === "note" && <Noted note={item} />}
            {item.kind === "file" && <NotedFile note={item} />}
            {item.kind === "renamed" && (
              <Line icon="edit" at={item.at}>
                {person(item.by)} renamed the session to “{item.name}”
              </Line>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Said({ message }: { message: Message }) {
  const { nameOf: person, list } = useSession();
  const { by, at, text, run, files } = message;
  return (
    <article className="said">
      <Avatar name={person(by)} />
      <div>
        <p className="author">
          <strong>{person(by)}</strong>
          {run && (
            <span>
              to {run.agent} · {nameOf(run, list.tasks)}
            </span>
          )}
          <Time at={at} />
        </p>
        <LongText text={text} />
        <FileChips files={files} />
        {run && <p className="help">{deliveryOf(message, run)}</p>}
      </div>
    </article>
  );
}

function deliveryOf(
  { isDelivered, urgent }: Message,
  { agent, end }: Run,
): string {
  if (isDelivered && urgent) return `${agent} stopped its step to read this.`;
  if (isDelivered && !end)
    return `${agent} has this, and reads it after its current step.`;
  if (isDelivered) return `${agent} got this while it worked.`;
  return end
    ? `${agent} did not get this, because its run ended first.${end.status === "done" ? "" : " A retry includes it."}`
    : `Waiting for ${agent}…`;
}

/** Why a run began. */
function Asked({ run }: { run: Run }) {
  const { nameOf: person, list, details } = useSession();
  const { agent, by, at } = run;
  const task = run.taskId && (
    <a {...follow(sessionPath(details.id, { name: "task", id: run.taskId }))}>
      {nameOf(run, list.tasks)}
    </a>
  );
  if (run.because)
    return (
      <Line icon="branch" at={at}>
        {agent} got {task} back, to{" "}
        {run.because === "conflict"
          ? "resolve the conflict"
          : "make the checks pass"}
      </Line>
    );
  if (run.reviews) return null; // the card says it all
  const text = run.isTyped
    ? withoutMentions(run.task, agent)
    : run.revises
      ? run.feedback
      : undefined;
  const what = run.retryOf
    ? "asked for another try of"
    : run.revises
      ? "sent back"
      : "started";
  const about = run.plan
    ? `asked ${agent} for ${run.retryOf ? "another try of the plan" : "a plan"}`
    : null;
  if (!text || run.retryOf)
    return (
      <Line icon="play" at={at}>
        {person(by)}{" "}
        {about ?? (
          <>
            {what} {task ?? nameOf(run, list.tasks)}
          </>
        )}
      </Line>
    );
  return (
    <article className="said">
      <Avatar name={person(by)} />
      <div>
        <p className="author">
          <strong>{person(by)}</strong>
          <span>
            {about ?? (run.revises ? <>sent back {task}</> : `to ${agent}`)}
          </span>
          <Time at={at} />
        </p>
        <LongText text={text} />
        <FileChips files={run.files ?? []} />
      </div>
    </article>
  );
}

function Line(props: {
  icon: IconName;
  at: string;
  tone?: "good" | "bad";
  children: React.ReactNode;
}) {
  return (
    <p className="line" data-tone={props.tone}>
      <Icon name={props.icon} />
      <span>{props.children}</span>
      <Time at={props.at} />
    </p>
  );
}

function Noted({ note }: { note: Note }) {
  const { nameOf: person, list, details } = useSession();
  const { what, run, by, at, merge, to } = note;
  const name = nameOf(run, list.tasks);
  const task = run.taskId ? (
    <a {...follow(sessionPath(details.id, { name: "task", id: run.taskId }))}>
      {name}
    </a>
  ) : (
    name
  );
  if (what === "handed over")
    return (
      <Line icon="play" at={at}>
        {person(by)}{" "}
        {to === by ? "took over" : `made ${person(to)} the owner of`}{" "}
        {run.agent}’s run on {task}
      </Line>
    );
  if (what === "locked" || what === "unlocked")
    return (
      <Line icon="lock" at={at}>
        {person(by)} {what} {run.agent}’s run on {task}
      </Line>
    );
  if (what === "approved")
    return (
      <Line icon="check" at={at}>
        {person(by)} approved {task}
      </Line>
    );
  if (what === "withdrawn")
    return (
      <Line icon="undo" at={at}>
        {by ? person(by) : "Buildmoot"} took back the approval of {task}
      </Line>
    );
  if (what === "pull request") {
    const { url, number, isNew } = run.publication ?? {};
    return (
      <Line icon="branch" at={at} tone="good">
        {isNew ? "Opened" : "Updated"}{" "}
        <a href={url} target="_blank" rel="noreferrer">
          pull request #{number}
        </a>
        , sent by {person(by)}
      </Line>
    );
  }
  if (merge?.result === "joined")
    return (
      <Line icon="branch" at={at} tone="good">
        Merged {task}
        {merge.checked && ", checks passed"}
      </Line>
    );
  return (
    <Line icon="alert" at={at} tone="bad">
      {task}{" "}
      {merge?.result === "conflict"
        ? `conflicts with newer code in ${plural(merge.files.length, "file")}`
        : merge?.result === "checks"
          ? "does not pass the checks on the combined code"
          : `was not merged. ${merge?.result === "problem" ? merge.problem : ""}`}
    </Line>
  );
}

/** What a person did with a file. */
function NotedFile({ note }: { note: FileNote }) {
  const { nameOf, files, details } = useSession();
  const { by, at, what, versions, text, fileId } = note;
  const file = files.get(fileId);
  if (!file) return null;
  // One version shows what was different. After several, the file itself says more.
  const [first, version] = versions ?? [];
  const view = {
    ...({ name: "file", id: fileId } as const),
    ...(version && first === version && { version }),
  };
  return (
    <Line icon={what === "commented on" ? "chat" : "file"} at={at}>
      {nameOf(by)} {what}{" "}
      <a {...follow(sessionPath(details.id, view))}>{file.name}</a>
      {text && `: “${text.length > 200 ? `${text.slice(0, 200)}…` : text}”`}
    </Line>
  );
}
