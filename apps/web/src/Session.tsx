import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  dollars,
  mentionsClaude,
  type Me,
  type SessionDetails,
} from "@buildmoot/shared";
import { api, messageOf, NotFound } from "./api.ts";
import { toConversation, type Message, type Run } from "./conversation.ts";
import { followSession, type LiveState } from "./live.ts";
import { follow } from "./navigation.ts";
import { People } from "./People.tsx";
import { RunCard } from "./RunCard.tsx";
import { ProjectChoice, useProjects } from "./Sessions.tsx";

const NOTHING: LiveState = {
  events: [],
  present: [],
  isLoaded: false,
  isConnected: false,
};

/** Everything about a session, kept up to date while its page is open. */
function useSession(id: string) {
  const [live, setLive] = useState(NOTHING);
  const [details, setDetails] = useState<SessionDetails | null>(null);
  const [problem, setProblem] = useState("");
  const [isGone, setGone] = useState(false);
  /** Resolves to false if the session is not there for this person. */
  const loadDetails = useCallback(async () => {
    try {
      setDetails(await api<SessionDetails>("GET", `/api/sessions/${id}`));
      setProblem("");
    } catch (error) {
      setProblem(messageOf(error));
      setGone(error instanceof NotFound);
      return !(error instanceof NotFound);
    }
    return true;
  }, [id]);
  useEffect(() => {
    void loadDetails();
    const session = followSession({
      connect: (after) =>
        new WebSocket(
          `${location.origin.replace(/^http/, "ws")}/api/sessions/${id}/live?after=${after}`,
        ),
      onChange: setLive,
      mayRetry: loadDetails,
    });
    const { disconnect, reconnect, stop } = session;
    addEventListener("offline", disconnect);
    addEventListener("online", reconnect);
    document.addEventListener("visibilitychange", reconnect);
    return () => {
      stop();
      removeEventListener("offline", disconnect);
      removeEventListener("online", reconnect);
      document.removeEventListener("visibilitychange", reconnect);
    };
  }, [id, loadDetails]);
  return { live, details, problem, isGone, loadDetails };
}

/** Turns true once `value` has been true for a while, so that a short interruption shows nothing. */
function useLasting(value: boolean, ms: number) {
  const [isLasting, setLasting] = useState(false);
  useEffect(() => {
    if (!value) return setLasting(false);
    const timer = setTimeout(() => setLasting(true), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return isLasting;
}

/** Stays at the end while new things arrive, unless the person has scrolled up to read. */
function useFollowEnd(content: unknown) {
  const isAtEnd = useRef(true);
  useEffect(() => {
    const check = () => {
      const { scrollHeight } = document.documentElement;
      isAtEnd.current = innerHeight + scrollY > scrollHeight - 80;
    };
    addEventListener("scroll", check, { passive: true });
    return () => removeEventListener("scroll", check);
  }, []);
  useEffect(() => {
    if (isAtEnd.current) scrollTo(0, document.documentElement.scrollHeight);
  }, [content]);
}

export function Session({ id, me }: { id: string; me: Me }) {
  const session = useSession(id);
  const { live, details, problem: missing, isGone, loadDetails } = session;
  const [problem, setProblem] = useState("");
  const { events } = live;
  const conversation = useMemo(() => toConversation(events), [events]);
  const isOffline = useLasting(!live.isConnected, 2000);
  const { items, active, latest, cost } = conversation;
  const isLoaded = live.isLoaded && details !== null && !isGone;
  useFollowEnd(isLoaded && conversation);

  // Someone new may have joined the conversation, so their name is looked up.
  const isNew =
    details &&
    items.some(
      (i) =>
        !(i.by in details.people) ||
        (i.kind === "run" &&
          [i.stoppedBy, i.publication?.by].some(
            (id) => id && !(id in details.people),
          )),
    );
  useEffect(() => {
    if (isNew) void loadDetails();
  }, [isNew, loadDetails]);

  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!isLoaded) return;
    document.title = `${details.goal.slice(0, 60)} · Buildmoot`;
    heading.current?.focus({ preventScroll: true });
    return () => void (document.title = "Buildmoot");
  }, [isLoaded]);

  const act = async (run: Run, action: "stop" | "retry") => {
    setProblem("");
    const body = { key: crypto.randomUUID() };
    await api(
      "POST",
      `/api/sessions/${id}/runs/${run.runId}/${action}`,
      body,
    ).catch((error) => setProblem(messageOf(error)));
  };

  const back = <a {...follow("/")}>All sessions</a>;
  if (!isLoaded)
    return (
      <main className="session">
        {back}
        <p role={missing ? "alert" : undefined}>{missing || "Loading…"}</p>
      </main>
    );
  return (
    <main className="session">
      <header>
        <div className="row">
          {back}
          <span>{details.workspace.name}</span>
        </div>
        <h1 ref={heading} tabIndex={-1} title={details.goal}>
          {details.goal}
        </h1>
        <p className="help">
          {isOffline ? (
            <span role="status">
              Not connected. Trying again… You will then see what you missed.
            </span>
          ) : (
            <>
              Here now:{" "}
              {[
                ...live.present.map((p) =>
                  p.id === me.id ? `${p.login} (you)` : p.login,
                ),
                ...(active ? ["Claude (working)"] : []),
              ].join(", ")}
            </>
          )}
        </p>
        <div className="row">
          <span>Cost so far: {dollars(cost)}</span>
          {active && (
            <button
              className="danger"
              disabled={active.stopping}
              onClick={() => void act(active, "stop")}
            >
              {active.stopping ? "Stopping…" : "Stop Claude"}
            </button>
          )}
        </div>
      </header>
      <details className="people">
        <summary>People and invitations</summary>
        <People workspace={details.workspace} isInSession />
      </details>
      <ol aria-label="Conversation">
        {items.map((item) => (
          <li key={item.seq}>
            <article>
              <p className="author">
                <strong>{details.people[item.by] ?? "Someone"}</strong>
                {item.kind === "message"
                  ? item.run
                    ? " to Claude"
                    : " to people"
                  : item.retryOf
                    ? " asked Claude to try again"
                    : " asked Claude"}
                <Time at={item.at} />
              </p>
              <p className="text">
                {item.kind === "run" ? item.task : item.text}
              </p>
              {item.kind === "message" && item.run && (
                <p className="help">{deliveryOf(item, item.run)}</p>
              )}
            </article>
            {item.kind === "run" && (
              <RunCard
                sessionId={id}
                run={item}
                people={details.people}
                isLatest={item === latest}
                pullRequest={conversation.pullRequest}
                onRetry={
                  item === latest && item.end && item.end.status !== "done"
                    ? () => void act(item, "retry")
                    : undefined
                }
              />
            )}
          </li>
        ))}
      </ol>
      {problem && <p role="alert">{problem}</p>}
      <Composer details={details} active={active} />
    </main>
  );
}

function deliveryOf({ isDelivered, urgent }: Message, { end }: Run): string {
  if (isDelivered && urgent) return "Claude stopped its step to read this.";
  if (isDelivered && !end)
    return "Claude has this, and reads it after its current step.";
  if (isDelivered) return "Claude got this while it worked.";
  return end
    ? `Claude did not get this, because its run ended first.${end.status === "done" ? "" : " A retry includes it."}`
    : "Waiting for Claude…";
}

function Time({ at }: { at: string }) {
  const date = new Date(at);
  const isToday = date.toDateString() === new Date().toDateString();
  return (
    <time dateTime={at} title={date.toLocaleString()}>
      {date.toLocaleString([], {
        ...(isToday ? {} : { day: "numeric", month: "short" }),
        hour: "2-digit",
        minute: "2-digit",
      })}
    </time>
  );
}

interface ComposerProps {
  details: SessionDetails;
  /** The run that is waiting or working. */
  active: Run | undefined;
}

function Composer({ details, active }: ComposerProps) {
  const { projects, missing, load } = useProjects(details.workspace.id);
  const [projectId, setProjectId] = useState(details.projectId);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const chosen = projects.find((p) => p.id === projectId) ?? projects[0];
  const isForClaude = mentionsClaude(text);
  const problemForClaude = !isForClaude
    ? null
    : active
      ? active.stopping
        ? "Claude is stopping. You can send this in a moment."
        : null
      : missing;
  const canSend = !busy && text.trim() && !problemForClaude;

  // Kept until it works, so that sending the same thing again has no second effect.
  const attempt = useRef({ request: "", key: "" });
  const send = async (path: string, body: object) => {
    if (!canSend) return;
    const request = JSON.stringify([path, body]);
    if (attempt.current.request !== request)
      attempt.current = { request, key: crypto.randomUUID() };
    setBusy(true);
    setProblem("");
    try {
      const { key } = attempt.current;
      await api("POST", `/api/sessions/${details.id}/${path}`, {
        key,
        ...body,
      });
      attempt.current = { request: "", key: "" };
      setText("");
      scrollTo(0, document.documentElement.scrollHeight);
    } catch (error) {
      setProblem(messageOf(error));
    }
    setBusy(false);
  };

  // What is shown as the recipient decides where this goes. If a run ends or begins at the same
  // moment, the backend refuses it, and the person sees the new recipient before sending again.
  const submit = (urgent: boolean) => {
    if (!isForClaude) return send("messages", { text });
    if (active) return send(`runs/${active.runId}/messages`, { text, urgent });
    if (chosen) return send("runs", { projectId: chosen.id, task: text });
  };
  const box = useRef<HTMLTextAreaElement>(null);
  const mention = () => {
    setText(`@Claude ${text}`);
    box.current?.focus();
  };
  const owner = active && (details.people[active.by] ?? "someone");

  return (
    <form
      className="stack"
      onFocus={load}
      onSubmit={(e) => {
        e.preventDefault();
        void submit(false);
      }}
    >
      <label>
        Message
        <textarea
          ref={box}
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={3}
          maxLength={20_000}
          aria-describedby="composer-help"
        />
      </label>
      <p id="composer-help" role="status" className="recipient">
        {isForClaude ? (
          <>
            <strong>To Claude.</strong>{" "}
            {problemForClaude ??
              (active
                ? `Adds to the run that ${owner} started. Claude reads it after its current step.`
                : `Starts a run in ${chosen?.fullName ?? "the repository"}, and you will own it.`)}{" "}
            Everyone here sees it too.
          </>
        ) : (
          <>
            <strong>To people.</strong> Claude does not act on this. Mention
            @Claude to give it work.
          </>
        )}
      </p>
      {isForClaude && !active && projects.length > 1 && (
        <ProjectChoice
          projects={projects}
          value={chosen?.id}
          onChange={setProjectId}
        />
      )}
      <div className="buttons">
        <button disabled={!canSend}>
          {isForClaude ? "Send to Claude" : "Send to people"}
        </button>
        {isForClaude && active && (
          <button
            type="button"
            disabled={!canSend}
            onClick={() => void submit(true)}
          >
            Interrupt and send now
          </button>
        )}
        {!isForClaude && (
          <button type="button" onClick={mention}>
            Mention @Claude
          </button>
        )}
      </div>
      {problem && <p role="alert">{problem}</p>}
    </form>
  );
}
