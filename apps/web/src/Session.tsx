import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  dollars,
  hasRole,
  shortName,
  type Me,
  type SessionDetails,
} from "@buildmoot/shared";
import { api, createSender, messageOf, NotFound } from "./api.ts";
import { Code } from "./Code.tsx";
import { Composer } from "./Composer.tsx";
import { SessionProvider, useSession, type SessionContext } from "./context.ts";
import { toConversation, type Run } from "./conversation.ts";
import { Files, OneFile } from "./Files.tsx";
import { toFiles } from "./files.ts";
import { Icon } from "./icons.tsx";
import { followSession, heedNetwork, type LiveState } from "./live.ts";
import { follow, go, sessionPath, type View } from "./navigation.ts";
import { People } from "./People.tsx";
import {
  rememberedProject,
  rememberProject,
  useProjects,
} from "./Sessions.tsx";
import { TaskPage } from "./TaskPage.tsx";
import { needsPerson, stageOf, toTasks } from "./tasks.ts";
import { Tasks } from "./Tasks.tsx";
import { Thread } from "./Thread.tsx";
import {
  Action,
  Avatar,
  confirmed,
  Menu,
  nameOfSession,
  PageHeader,
  plural,
  useMedia,
} from "./ui.tsx";

const NOTHING: LiveState = {
  events: [],
  present: [],
  role: null,
  isLoaded: false,
  isConnected: false,
};

/** Everything about a session, kept up to date while its page is open. */
function useLiveSession(id: string) {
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
    const ignoreNetwork = heedNetwork(session);
    return () => {
      ignoreNetwork();
      session.stop();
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

interface SessionProps {
  id: string;
  view: View;
  me: Me;
  /** Tells the navigation which workspace this session belongs to. */
  onWorkspace: (id: string) => void;
  /** Tells it that the session has another name now. */
  onRenamed: () => void;
  /** Tells it that this person has another role now. */
  onRole: () => void;
}

export function Session(props: SessionProps) {
  const { id, view, me, onWorkspace, onRenamed, onRole } = props;
  const session = useLiveSession(id);
  const { live, problem, isGone, loadDetails } = session;
  // The connection says at once when the role changes.
  const { role } = live;
  const details = useMemo(() => {
    const { details } = session;
    if (!details || !role) return details;
    return { ...details, workspace: { ...details.workspace, role } };
  }, [session.details, role]);
  const hasNewRole = Boolean(
    role && session.details && role !== session.details.workspace.role,
  );
  useEffect(() => {
    if (!hasNewRole) return;
    void loadDetails();
    onRole();
  }, [hasNewRole, loadDetails, onRole]);
  const isLoaded = live.isLoaded && details !== null && !isGone;
  const workspaceId = details?.workspace.id;
  useEffect(() => {
    if (workspaceId) onWorkspace(workspaceId);
  }, [workspaceId, onWorkspace]);
  if (isLoaded)
    return (
      <Loaded
        {...{ me, view, live, details, onRenamed }}
        onNewName={loadDetails}
      />
    );
  return (
    <main className="content">
      <PageHeader>
        <h1>{problem ? "This session cannot be opened" : "Loading…"}</h1>
      </PageHeader>
      {problem && <p role="alert">{problem}</p>}
      {problem && <a {...follow("/")}>All sessions</a>}
    </main>
  );
}

interface LoadedProps {
  me: Me;
  view: View;
  live: LiveState;
  details: SessionDetails;
  /** Called when someone new appears, whose name is not known yet. */
  onNewName: () => unknown;
  onRenamed: () => void;
}

function Loaded(props: LoadedProps) {
  const { me, view, live, details, onNewName, onRenamed } = props;
  const { id } = details;
  const { role } = details.workspace;
  const canWork = hasRole(role, "editor");
  const { events } = live;
  const conversation = useMemo(() => toConversation(events), [events]);
  const list = useMemo(() => toTasks(events), [events]);
  const files = useMemo(() => toFiles(events), [events]);
  const { active, runs } = conversation;
  const { tasks } = list;
  const isWide = useMedia("(min-width: 70rem)");
  const [isFull, setFull] = useState(false); // the panel takes the conversation's place
  const [problem, setProblem] = useState("");
  /** A new object each time that someone asks to write to a run. */
  const [address, setAddress] = useState<{ run: Run } | null>(null);
  const { projects, missingFor, load, isLoaded } = useProjects(
    details.workspace.id,
  );
  const [projectId, setProjectId] = useState(() => {
    const { projectId, withoutRepository } = details;
    const known = projectId ?? (withoutRepository ? null : undefined);
    const chosen = rememberedProject(id);
    return chosen === undefined ? known : chosen;
  });
  const setProject = (chosen: string | null) => {
    rememberProject(id, chosen);
    setProjectId(chosen);
  };
  // With several, people choose. A guess could send agents to work on the wrong one.
  const isOnlyFiles = projectId === null || (isLoaded && !projects.length);
  const project = isOnlyFiles
    ? null
    : (projects.find((p) => p.id === projectId) ??
      (projects.length === 1 ? projects[0] : undefined));
  const first = conversation.items.find(
    (item) => item.kind === "run" || item.kind === "message",
  );
  const named = events.findLast((e) => e.type === "session.named");
  const name = nameOfSession(
    named?.payload.name ??
      shortName(
        details.goal.trim() ||
          (first?.kind === "run" ? first.task : (first?.text ?? "")),
      ),
  );

  const isKnown = (person: string | null | undefined) =>
    !person ||
    person in details.people ||
    person in details.formerAgents ||
    details.agents.some((a) => a.id === person);
  const isNew =
    conversation.items.some((i) => !isKnown(i.by)) ||
    runs.some((run) => !isKnown(run.owner)) ||
    tasks.some((t) => ![t.by, t.responsible, t.approved?.by].every(isKnown));
  useEffect(() => {
    if (isNew) void onNewName();
  }, [isNew]);

  const post = useRef(createSender()).current;
  const show = useCallback((next: View) => go(sessionPath(id, next)), [id]);
  const context: SessionContext = {
    ...{ details, name, me, conversation, list, files, projects },
    ...{ project, setProject, fail: setProblem },
    ...{ role, canWork, show, reload: () => void onNewName() },
    maySteer: (run) => canWork && (!run.isLocked || run.owner === me.id),
    reloadProjects: () => (load(), void onNewName()),
    missingFor: (agent) =>
      missingFor(agent) ??
      (projects.length > 0 && !project
        ? "Choose a repository first, or that there is none."
        : null),
    runsOf: (taskId) => runs.filter((run) => run.taskId === taskId),
    nameOf: (who) =>
      (who && details.people[who]) ||
      live.present.find((p) => p.id === who)?.login || // has just joined
      details.agents.find((a) => a.id === who)?.name ||
      (who && details.formerAgents[who]) ||
      (who ? "Someone" : "Nobody"),
    send: async (path, body = {}, method = "POST") => {
      setProblem("");
      try {
        await post(method, `/api/sessions/${id}/${path}`, body);
        return true;
      } catch (error) {
        setProblem(messageOf(error));
        return false;
      }
    },
    writeTo: (run) => {
      setFull(false);
      if (!isWide) show({ name: "conversation" });
      setAddress({ run });
    },
  };

  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    document.title = `${name.slice(0, 60)} · Buildmoot`;
    return () => void (document.title = "Buildmoot");
  }, [name]);
  const lastName = useRef(name);
  useEffect(() => {
    if (lastName.current !== name) onRenamed();
    lastName.current = name;
  }, [name, onRenamed]);
  // Not when the name changes, because someone may be writing.
  useEffect(() => heading.current?.focus({ preventScroll: true }), [id]);

  const waiting = tasks.filter((task) =>
    needsPerson(stageOf(task, context.runsOf(task.id).at(-1))),
  ).length;
  // Beside the conversation there is always something to see.
  const start: View = { name: isOnlyFiles ? "files" : "tasks" };
  const panel = view.name === "conversation" ? start : view;
  const [lastTask, setLastTask] = useState<string>();
  const taskId = panel.name === "task" ? panel.id : lastTask;
  useEffect(() => setLastTask(taskId), [taskId]);
  const shown = isWide ? panel.name : view.name;
  const showsThread = isWide ? !isFull : view.name === "conversation";
  const tab = (
    name: "conversation" | "tasks" | "files" | "code",
    label: string,
  ) => (
    <a
      {...follow(sessionPath(id, { name }))}
      aria-current={shown === name || `${shown}s` === name ? "page" : undefined}
    >
      {label}
      {name === "tasks" && waiting > 0 && (
        <span className="count" title={`${waiting} waiting for a person`}>
          {waiting}
        </span>
      )}
    </a>
  );
  const tabs = (
    <>
      {tab("tasks", "Tasks")}
      {tab("files", "Files")}
      {(!isOnlyFiles || conversation.code.size > 0) && tab("code", "Code")}
    </>
  );
  const isOffline = useLasting(!live.isConnected, 2000);
  return (
    <SessionProvider value={context}>
      <main className="session">
        <PageHeader>
          <h1 ref={heading} tabIndex={-1} title={details.goal || name}>
            {name}
          </h1>
          <div className="session-facts">
            <Present {...{ live, me, details }} />
            <span className="cost" title="What the models have cost so far">
              {dollars(conversation.cost)}
            </span>
            {canWork && <StopAll />}
            {canWork && (
              <SessionMenu
                canDelete={role === "admin" || events[0]?.actor.id === me.id}
              />
            )}
          </div>
        </PageHeader>
        {isOffline && (
          <p role="status" className="offline">
            Not connected. Trying again… You will then see what you missed.
          </p>
        )}
        {!isWide && (
          <nav className="tabs" aria-label="Session">
            {tab("conversation", "Conversation")}
            {tabs}
          </nav>
        )}
        {problem && (
          <div role="alert" className="toast">
            {problem}
            <Action
              icon="close"
              look="ghost"
              aria-label="Close this message"
              onClick={() => setProblem("")}
            />
          </div>
        )}
        <div className={isWide && !isFull ? "split" : "single"}>
          {/* Stays when it is not shown, so that nothing that someone is writing gets lost. */}
          <section
            className="talk"
            aria-label="Conversation"
            hidden={!showsThread}
          >
            <Thread isShown={showsThread} />
            <Composer active={active} address={address} />
          </section>
          <section
            className="panel"
            aria-label={
              shown === "code"
                ? "Code"
                : /^file/.test(shown)
                  ? "Files"
                  : "Tasks"
            }
            hidden={!isWide && view.name === "conversation"}
          >
            {isWide && (
              <nav className="tabs" aria-label="Beside the conversation">
                {tabs}
                <span className="space" />
                <Action
                  icon={isFull ? "chat" : "expand"}
                  look="ghost"
                  aria-label={
                    isFull ? "Show the conversation" : "Use the whole width"
                  }
                  title={
                    isFull ? "Show the conversation" : "Use the whole width"
                  }
                  onClick={() => setFull(!isFull)}
                />
              </nav>
            )}
            <div className="panel-body" hidden={panel.name !== "tasks"}>
              <Tasks isPlanning={active.some((run) => run.plan)} />
            </div>
            {/* Stays too, for the same reason. */}
            {taskId && (
              <div
                className="panel-body"
                key={taskId}
                hidden={panel.name !== "task"}
              >
                <TaskPage id={taskId} />
              </div>
            )}
            {panel.name === "files" && (
              <div className="panel-body">
                <Files />
              </div>
            )}
            {panel.name === "file" && (
              <div className="panel-body" key={panel.id}>
                <OneFile id={panel.id} version={panel.version} />
              </div>
            )}
            {panel.name === "code" && (
              <div className="panel-body">
                <Code />
              </div>
            )}
          </section>
        </div>
      </main>
    </SessionProvider>
  );
}

function StopAll() {
  const { conversation, list, send, maySteer } = useSession();
  const { runs } = conversation;
  const active = conversation.active.filter(maySteer);
  const locked = conversation.active.length - active.length;
  const scheduled = list.tasks.filter((t) => t.startBy).length;
  const approved = runs.filter((run) => run.approval).length;
  if (!active.length && !approved) return null;
  const isStopping =
    !approved && active.every((run) => run.stopping) && !scheduled;
  const stop = async () => {
    const also = [
      scheduled > 0 &&
        `${plural(scheduled, "task")} will not start by themselves any more`,
      approved > 0 &&
        `${plural(approved, "approval")} will be taken back, so nothing more is merged`,
    ].filter(Boolean);
    const question = {
      title: `Stop all work in this session?`,
      text: `${plural(active.length, "run")} will be stopped. ${also.length ? `${also.join(", and ")}. ` : ""}What agents have changed so far is kept.${locked ? ` ${plural(locked, "locked run")} of others will go on.` : ""}`,
      action: "Stop everything",
    };
    if (active.length + also.length > 1 && !(await confirmed(question))) return;
    await send("stop");
  };
  return (
    <Action
      icon="stop"
      look="danger"
      disabled={isStopping}
      onClick={stop}
      aria-label={isStopping ? "Stopping" : "Stop all work"}
    >
      {isStopping ? "Stopping…" : "Stop"}
    </Action>
  );
}

/** Whoever may work in it can rename a session. Only its starter and admins can delete it. */
function SessionMenu({ canDelete }: { canDelete: boolean }) {
  const [isRenaming, setRenaming] = useState(false);
  const { conversation, details, fail, name } = useSession();
  const remove = async () => {
    fail("");
    if (conversation.active.length)
      return fail(
        "Agents are still at work here. Stop them first, and then delete the session.",
      );
    const question = {
      title: "Delete this session?",
      text: `“${name}” disappears for everyone, with its messages, tasks, files and the work of its agents. This cannot be undone. Pull requests on GitHub stay.`,
      action: "Delete",
    };
    if (!(await confirmed(question))) return;
    try {
      await api("DELETE", `/api/sessions/${details.id}`);
    } catch (error) {
      // It is gone already, maybe by an earlier try whose answer got lost.
      if (!(error instanceof NotFound)) return fail(messageOf(error));
    }
    go("/");
  };
  return (
    <>
      <Menu label="More about this session">
        <button onClick={() => setRenaming(true)}>Rename session</button>
        {canDelete && (
          <button className="danger" onClick={() => void remove()}>
            Delete session
          </button>
        )}
      </Menu>
      {isRenaming && <Rename onClose={() => setRenaming(false)} />}
    </>
  );
}

function Rename({ onClose }: { onClose: () => void }) {
  const { details, name } = useSession();
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const post = useRef(createSender()).current;
  const [text, setText] = useState(name);
  const [problem, setProblem] = useState("");
  const [isSaving, setSaving] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
    field.current?.select();
  }, []);
  const close = () => {
    dialog.current?.close(); // gives the focus back
    onClose();
  };
  const save = async () => {
    setProblem("");
    setSaving(true);
    try {
      await post("PUT", `/api/sessions/${details.id}/name`, {
        name: text.trim(),
      });
      close();
    } catch (error) {
      setProblem(messageOf(error));
      setSaving(false);
    }
  };
  return (
    <dialog
      ref={dialog}
      aria-labelledby="rename-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim() && !isSaving) void save();
        }}
      >
        <h2 id="rename-title">Rename session</h2>
        <label>
          Name
          <input
            ref={field}
            value={text}
            maxLength={100}
            autoComplete="off"
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        {problem && <p role="alert">{problem}</p>}
        <div className="buttons end">
          <button type="button" className="button plain" onClick={close}>
            Cancel
          </button>
          <button className="button" disabled={!text.trim() || isSaving}>
            Rename
          </button>
        </div>
      </form>
    </dialog>
  );
}

/** Who has the session open, and a way to invite more people. */
function Present({
  live,
  me,
  details,
}: {
  live: LiveState;
  me: Me;
  details: SessionDetails;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [isOpen, setOpen] = useState(false);
  const names = live.present.map((p) =>
    p.id === me.id ? `${p.login} (you)` : p.login,
  );
  return (
    <>
      <button
        className="present"
        aria-label={`Here now: ${names.join(", ")}. Show people and invitations`}
        title={`Here now: ${names.join(", ")}`}
        onClick={() => {
          setOpen(true);
          dialog.current?.showModal();
        }}
      >
        {live.present.slice(0, 4).map((p) => (
          <Avatar key={p.id} name={p.login} />
        ))}
        {live.present.length > 4 && <span>+{live.present.length - 4}</span>}
        <span className="invite">
          <Icon name="plus" />
        </span>
      </button>
      <dialog
        ref={dialog}
        aria-labelledby="people-title"
        onClose={() => setOpen(false)}
      >
        <div className="row">
          <h2 id="people-title">People in {details.workspace.name}</h2>
          <Action
            icon="close"
            look="ghost"
            aria-label="Close"
            onClick={() => dialog.current?.close()}
          />
        </div>
        {isOpen && <People workspace={details.workspace} isInSession />}
      </dialog>
    </>
  );
}
