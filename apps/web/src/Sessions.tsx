import { useEffect, useRef, useState } from "react";
import {
  aKeyOf,
  type Agent,
  type Project,
  type SessionSummary,
  type Spending,
  type Workspace,
} from "@buildmoot/shared";
import { api, messageOf } from "./api.ts";
import { Icon } from "./icons.tsx";
import { follow, go, sessionPath, settingsPath } from "./navigation.ts";
import { Action, ago, nameOfSession, PageHeader, Pill, plural } from "./ui.tsx";

interface SessionsProps {
  workspace: Workspace;
  /** Undefined until they are known. */
  sessions?: SessionSummary[];
}

/** A form that starts a session, and the workspace's sessions. */
export function Sessions({ workspace, sessions }: SessionsProps) {
  const path = `/api/workspaces/${workspace.id}/sessions`;
  // Kept until it works, so that trying again does not make a second session.
  const attempt = useRef({ request: "", sessionId: "" });
  const start: NewSessionProps["onStart"] = async (
    ...[task, begin, projectId, agentId]
  ) => {
    const request = JSON.stringify([task, begin, projectId, agentId]);
    if (attempt.current.request !== request)
      attempt.current = { request, sessionId: crypto.randomUUID() };
    const { sessionId } = attempt.current;
    await api("POST", path, { sessionId, key: "create", goal: task });
    if (projectId) rememberProject(sessionId, projectId);
    if (begin === "run")
      await api("POST", `/api/sessions/${sessionId}/runs`, {
        ...{ key: "first-run", task, projectId, agentId },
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
        <h1>New session</h1>
      </PageHeader>
      <NewSession workspace={workspace} onStart={start} />
      <section>
        <h2>Sessions in {workspace.name}</h2>
        {sessions?.length === 0 && (
          <p className="empty">
            A session is one feature that people and agents build together. Your
            sessions will be listed here.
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
                      {s.done} of {plural(s.tasks, "task")} merged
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
  const missingFor = ({ name, provider }: Agent) =>
    projects?.length === 0
      ? "Connect a repository first."
      : providers && !providers.includes(provider)
        ? `${name} needs ${aKeyOf(provider)} first.`
        : null;
  return {
    ...{ projects: projects ?? [], missingFor, load },
    needsRepository: projects?.length === 0,
    needsKey: providers?.length === 0,
  };
}

/** The repository chosen for a session, in this browser. After the first run the session itself knows it. */
const projectKey = (sessionId: string) => `buildmoot.project.${sessionId}`;
export const rememberProject = (sessionId: string, projectId: string) =>
  localStorage.setItem(projectKey(sessionId), projectId);
export const rememberedProject = (sessionId: string) =>
  localStorage.getItem(projectKey(sessionId));

interface ProjectChoiceProps {
  projects: Project[];
  value: string | undefined;
  onChange: (id: string) => void;
}

export const ProjectChoice = ({
  projects,
  value,
  onChange,
}: ProjectChoiceProps) => (
  <select
    aria-label="Repository"
    value={value ?? ""}
    onChange={(e) => onChange(e.target.value)}
  >
    {!value && (
      <option value="" disabled>
        Choose a repository…
      </option>
    )}
    {projects.map((p) => (
      <option key={p.id} value={p.id}>
        {p.fullName}
      </option>
    ))}
  </select>
);

interface NewSessionProps {
  workspace: Workspace;
  /** Only a "run" gives an agent work at once. A "chat" can do without a task and a repository. */
  onStart: (
    task: string,
    begin: "run" | "plan" | "chat",
    projectId?: string,
    agentId?: string,
  ) => Promise<void>;
}

function NewSession({ workspace, onStart }: NewSessionProps) {
  const { projects, missingFor, load, ...needs } = useProjects(workspace.id);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [agentId, setAgentId] = useState("");
  useEffect(() => {
    const path = `/api/workspaces/${workspace.id}/agents`;
    api<Agent[]>("GET", path).then(setAgents, () => {});
  }, [workspace.id]);
  const agent =
    agents.find((a) => a.id === agentId) ??
    agents.find((a) => !missingFor(a)) ?? // one that can start right away
    agents[0];
  const missing = agent && missingFor(agent);
  const [projectId, setProjectId] = useState("");
  const [task, setTask] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const chosen = projects.find((p) => p.id === projectId) ?? projects[0];
  const canPlan = !busy && task.trim() !== "";
  const begin = (how: "run" | "plan" | "chat") => {
    setBusy(true);
    setProblem("");
    // A chat gets only a repository that somebody really chose, not the one that is shown at first.
    const its = how === "chat" ? projectId || undefined : chosen?.id;
    return onStart(task, how, its, agent?.id)
      .catch((error) => setProblem(messageOf(error)))
      .finally(() => setBusy(false));
  };
  return (
    <>
      {(needs.needsRepository || needs.needsKey) && (
        <Setup
          isOwner={workspace.role === "owner"}
          hasRepository={!needs.needsRepository}
          hasKey={!needs.needsKey}
        />
      )}
      <form
        className="writer"
        onFocus={load} // someone else may have changed something
        onSubmit={(e) => {
          e.preventDefault();
          if (canPlan) void begin("plan");
        }}
      >
        <textarea
          aria-label="What do you want to build?"
          placeholder="What do you want to build? Describe the feature, or a single task."
          value={task}
          onChange={(e) => setTask(e.target.value)}
          rows={4}
          maxLength={20_000}
          required
        />
        <div className="writer-bar">
          {projects.length > 0 && (
            <ProjectChoice
              projects={projects}
              value={chosen?.id}
              onChange={setProjectId}
            />
          )}
          {agents.length > 1 && (
            <select
              aria-label="Agent"
              value={agent?.id}
              onChange={(e) => setAgentId(e.target.value)}
            >
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          )}
          <span className="space" />
          <Action look="ghost" disabled={busy} onClick={() => begin("chat")}>
            Just chat
          </Action>
          <Action
            disabled={!canPlan || !chosen || !agent || Boolean(missing)}
            onClick={() => begin("run")}
          >
            Give to {agent?.name ?? "an agent"} now
          </Action>
          <button className="button primary" disabled={!canPlan}>
            Plan tasks first
          </button>
        </div>
      </form>
      <p className="help">
        A chat needs no description and no repository. Agents stay out of it
        until someone mentions them.
      </p>
      {missing && !needs.needsRepository && !needs.needsKey && (
        <p className="help">
          {missing}{" "}
          <a {...follow(settingsPath("agents"))}>Add it in Settings</a>
        </p>
      )}
      {problem && <p role="alert">{problem}</p>}
    </>
  );
}

interface SetupProps {
  isOwner: boolean;
  hasRepository: boolean;
  hasKey: boolean;
}
/** What a new workspace still needs before agents can work. */
function Setup({ isOwner, hasRepository, hasKey }: SetupProps) {
  const steps = [
    ["Connect a repository from GitHub", hasRepository, "repositories"],
    ["Add an API key of Anthropic or OpenAI", hasKey, "agents"],
  ] as const;
  return (
    <section className="card setup">
      <h2>Before agents can start</h2>
      <ol>
        {steps.map(([name, isDone, part]) => (
          <li key={part} data-done={isDone}>
            <Icon name={isDone ? "check" : "next"} />
            {isDone || !isOwner ? (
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
      {!isOwner && <p className="help">An owner of the workspace does this.</p>}
    </section>
  );
}
