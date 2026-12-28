import { useEffect, useRef, useState } from "react";
import {
  aKeyOf,
  hasRole,
  type Agent,
  type Project,
  type SessionSummary,
  type Spending,
  type Workspace,
} from "@buildmoot/shared";
import { api, messageOf } from "./api.ts";
import {
  FilePicker,
  pasteInto,
  PickedFiles,
  useAttachments,
  useDrop,
  type Attachments,
} from "./Files.tsx";
import { Icon } from "./icons.tsx";
import { follow, go, sessionPath, settingsPath } from "./navigation.ts";
import { ago, nameOfSession, PageHeader, Pill, plural } from "./ui.tsx";

interface SessionsProps {
  workspace: Workspace;
  /** Undefined until they are known. */
  sessions?: SessionSummary[];
}

/** A form that starts a session, and the workspace's sessions. */
export function Sessions({ workspace, sessions }: SessionsProps) {
  const canWork = hasRole(workspace.role, "editor");
  const path = `/api/workspaces/${workspace.id}/sessions`;
  // Kept until it works, so that trying again does not make a second session.
  const attempt = useRef({ request: "", sessionId: "" });
  const start: NewSessionProps["onStart"] = async (
    ...[task, begin, projectId, agentId, attached]
  ) => {
    const chosen = attached.picked.map((p) => p.id);
    const request = JSON.stringify([
      ...[task, begin, projectId, agentId, chosen],
    ]);
    if (attempt.current.request !== request)
      attempt.current = { request, sessionId: crypto.randomUUID() };
    const { sessionId } = attempt.current;
    const withoutRepository = projectId === null;
    await api("POST", path, {
      ...{ sessionId, key: "create", goal: task, withoutRepository },
    });
    if (projectId !== undefined) rememberProject(sessionId, projectId);
    const files = await attached.upload(sessionId, begin === "run");
    if (begin === "run")
      await api("POST", `/api/sessions/${sessionId}/runs`, {
        ...{ key: "first-run", task, projectId, agentId, files },
      });
    go(
      sessionPath(sessionId, {
        name: begin === "plan" ? "tasks" : "conversation",
      }),
    );
  };

  return (
    <main className="content">
      <PageHeader>
        <h1>{canWork ? "New session" : "Sessions"}</h1>
      </PageHeader>
      {canWork && <NewSession workspace={workspace} onStart={start} />}
      <section>
        <h2>Sessions in {workspace.name}</h2>
        {sessions?.length === 0 && (
          <p className="empty">
            A session is one feature or document that people and agents make
            together. Your sessions will be listed here.
          </p>
        )}
        <ul className="rows sessions">
          {sessions?.map((s) => (
            <li key={s.id}>
              <a {...follow(sessionPath(s.id))}>
                <span className="name">{nameOfSession(s.name)}</span>
                <span className="facts">
                  {s.waiting > 0 && (
                    <Pill tone="ask">{s.waiting} to review</Pill>
                  )}
                  {s.active > 0 && (
                    <Pill tone="busy">{plural(s.active, "run")} at work</Pill>
                  )}
                  {s.tasks > 0 && (
                    <span className="help">
                      {s.done} of {plural(s.tasks, "task")} done
                    </span>
                  )}
                  <span className="help when">{ago(s.changedAt)}</span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}

/** What agents can work on in this workspace, and what they still need for that. */
export function useProjects(workspaceId: string) {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [providers, setProviders] = useState<string[] | null>(null);
  const path = `/api/workspaces/${workspaceId}`;
  const load = () => {
    api<Project[]>("GET", `${path}/projects`).then(setProjects, () => {});
    api<Spending>("GET", `${path}/spending`).then(
      ({ keys }) => setProviders(keys.map((k) => k.provider)),
      () => {},
    );
  };
  useEffect(load, [path]);
  const missingFor = ({ name, provider, isPaused }: Agent) =>
    isPaused
      ? `${name} is paused.`
      : providers && !providers.includes(provider)
        ? `${name} needs ${aKeyOf(provider)} first.`
        : null;
  return {
    ...{ projects: projects ?? [], missingFor, load },
    isLoaded: projects !== null,
    needsRepository: projects?.length === 0,
    needsKey: providers?.length === 0,
  };
}

/** The repository chosen for a session, in this browser. After the first run the session itself knows it. */
const projectKey = (sessionId: string) => `buildmoot.project.${sessionId}`;
const NONE = "none";
/** Null stands for work without a repository. */
export const rememberProject = (sessionId: string, projectId: string | null) =>
  localStorage.setItem(projectKey(sessionId), projectId ?? NONE);
/** Undefined if nothing was chosen here. */
export function rememberedProject(
  sessionId: string,
): string | null | undefined {
  const id = localStorage.getItem(projectKey(sessionId));
  return id === NONE ? null : (id ?? undefined);
}

interface ProjectChoiceProps {
  projects: Project[];
  /** Null for no repository, and undefined if a person has to choose. */
  value: string | null | undefined;
  onChange: (id: string | null) => void;
}

export const ProjectChoice = ({
  projects,
  value,
  onChange,
}: ProjectChoiceProps) => (
  <select
    aria-label="Repository"
    value={value === null ? NONE : (value ?? "")}
    onChange={({ target }) =>
      onChange(target.value === NONE ? null : target.value)
    }
  >
    {value === undefined && (
      <option value="" disabled>
        Choose a repository…
      </option>
    )}
    {projects.map((p) => (
      <option key={p.id} value={p.id}>
        {p.fullName}
      </option>
    ))}
    <option value={NONE}>No repository</option>
  </select>
);

/** The ways to start without giving an agent work. Any other choice is the ID of an agent. */
const PLAN = "plan";
const CHAT = "chat";

interface NewSessionProps {
  workspace: Workspace;
  /** Only a "run" gives an agent work at once. A "chat" can do without a task and a repository. */
  onStart: (
    task: string,
    begin: "run" | "plan" | "chat",
    /** Null for work on files only, and undefined if nobody chose yet. */
    projectId: string | null | undefined,
    agentId: string | undefined,
    attached: Attachments,
  ) => Promise<void>;
}

function NewSession({ workspace, onStart }: NewSessionProps) {
  const { projects, missingFor, load, ...needs } = useProjects(workspace.id);
  /** Null until they are known. */
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [picked, setPicked] = useState("");
  useEffect(() => {
    const path = `/api/workspaces/${workspace.id}/agents`;
    api<Agent[]>("GET", path).then(setAgents, () => setAgents([]));
  }, [workspace.id]);
  // Without a choice, an agent that can start right away gets the work.
  const way =
    picked || (agents && (agents.find((a) => !missingFor(a))?.id ?? PLAN));
  const agent = agents?.find((a) => a.id === way);
  const missing = agent && missingFor(agent);
  const isChat = way === CHAT;
  const [projectId, setProjectId] = useState<string | null>();
  const attached = useAttachments();
  const box = useRef<HTMLTextAreaElement>(null);
  useDrop(box, "form", attached.add);
  const [task, setTask] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const chosen =
    projectId === null
      ? null
      : (projects.find((p) => p.id === projectId) ??
        projects[0] ??
        (needs.isLoaded ? null : undefined));
  const canStart =
    !busy &&
    way !== null &&
    (isChat || task.trim() !== "") &&
    (!agent || (chosen !== undefined && !missing));
  const start = () => {
    setBusy(true);
    setProblem("");
    const how = agent ? "run" : isChat ? "chat" : "plan";
    // A chat shows no repository, so it gets none. People choose one when they mention an agent.
    const its = isChat ? undefined : chosen && chosen.id;
    return onStart(task, how, its, agent?.id, attached)
      .catch((error) => setProblem(messageOf(error)))
      .finally(() => setBusy(false));
  };
  const hint = agent
    ? chosen
      ? `${agent.name} starts right away in ${chosen.fullName}.`
      : `${agent.name} starts right away, and writes documents and other files that you can read, edit and download here.`
    : isChat
      ? "Opens a conversation. Agents stay out of it until someone mentions them."
      : "Opens the task list, where an agent can draft the tasks or you add them yourself. No work starts before you say so.";
  return (
    <>
      {(needs.needsRepository || needs.needsKey) && (
        <Setup
          isAdmin={workspace.role === "admin"}
          hasRepository={!needs.needsRepository}
          hasKey={!needs.needsKey}
        />
      )}
      <form
        className="writer"
        onFocus={load} // someone else may have changed something
        onSubmit={(e) => {
          e.preventDefault();
          if (canStart) void start();
        }}
      >
        <textarea
          ref={box}
          aria-label="What do you want to make?"
          aria-describedby="new-session-help"
          placeholder={
            isChat
              ? "What do you want to talk about? You can leave this empty."
              : "What do you want to make? Describe a feature, a document, or a single task."
          }
          value={task}
          onChange={(e) => setTask(e.target.value)}
          onPaste={pasteInto(attached)}
          onKeyDown={(e) => {
            // Enter alone begins a new line, because descriptions are often long.
            if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey)) return;
            e.preventDefault();
            if (canStart) void start();
          }}
          rows={4}
          maxLength={20_000}
          required={!isChat}
        />
        <PickedFiles {...attached} />
        <div className="writer-bar">
          <FilePicker
            label="Attach files"
            look="ghost"
            onFiles={attached.add}
          />
          {projects.length > 0 && !isChat && (
            <ProjectChoice
              projects={projects}
              value={chosen && chosen.id}
              onChange={setProjectId}
            />
          )}
          {way !== null && (
            <select
              aria-label="How to start"
              value={way}
              onChange={(e) => setPicked(e.target.value)}
            >
              {agents?.map((a) => (
                <option key={a.id} value={a.id}>
                  Give to {a.name}
                </option>
              ))}
              <option value={PLAN}>Plan tasks first</option>
              <option value={CHAT}>Just chat</option>
            </select>
          )}
          <button
            className="button primary"
            disabled={!canStart}
            title="Ctrl+Enter or ⌘+Enter"
          >
            {busy ? "Starting…" : "Start"}
          </button>
        </div>
      </form>
      <p id="new-session-help" role="status" className="help">
        {missing ? (
          <>
            {missing}{" "}
            <a {...follow(settingsPath(agent.isPaused ? "agents" : "models"))}>
              {agent.isPaused ? "See the agents" : "Add it in Settings"}
            </a>
          </>
        ) : (
          way !== null && hint
        )}
      </p>
      {problem && <p role="alert">{problem}</p>}
    </>
  );
}

interface SetupProps {
  isAdmin: boolean;
  hasRepository: boolean;
  hasKey: boolean;
}
/** What a new workspace still needs before agents can work. */
function Setup({ isAdmin, hasRepository, hasKey }: SetupProps) {
  const steps = [
    ["Add an API key, such as Anthropic’s or OpenAI’s", hasKey, "models"],
    [
      "Connect a repository from GitHub, to work on code",
      ...([hasRepository, "repositories"] as const),
    ],
  ] as const;
  return (
    <section className="card setup">
      <h2>
        {hasKey ? "To let agents work on code" : "Before agents can start"}
      </h2>
      <ol>
        {steps.map(([name, isDone, part]) => (
          <li key={part} data-done={isDone}>
            <Icon name={isDone ? "check" : "next"} />
            {isDone || !isAdmin ? (
              <span>
                {name}
                {isDone && <span className="help"> Done</span>}
              </span>
            ) : (
              <a {...follow(settingsPath(part))}>{name}</a>
            )}
          </li>
        ))}
      </ol>
      {!isAdmin && <p className="help">An admin of the workspace does this.</p>}
    </section>
  );
}
