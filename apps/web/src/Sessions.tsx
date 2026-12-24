import { useEffect, useRef, useState } from "react";
import type {
  Project,
  SessionSummary,
  Spending,
  Workspace,
} from "@buildmoot/shared";
import { api, messageOf } from "./api.ts";
import { follow, go, sessionPath } from "./navigation.ts";

interface SessionsProps {
  workspace: Workspace;
  /** Goes up when a repository or the key changes on this page. */
  changes: number;
}

/** A workspace's sessions, and a form that starts a new one. */
export function Sessions({ workspace, changes }: SessionsProps) {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const path = `/api/workspaces/${workspace.id}/sessions`;
  useEffect(() => {
    api<SessionSummary[]>("GET", path).then(setSessions, () => {});
  }, [path]);

  // Kept until it works, so that trying again does not make a second session.
  const attempt = useRef({ sessionId: "", task: "", projectId: "" });
  const start = async (projectId: string, task: string) => {
    const { current: last } = attempt;
    if (last.task !== task || last.projectId !== projectId)
      attempt.current = { sessionId: crypto.randomUUID(), task, projectId };
    const { sessionId } = attempt.current;
    await api("POST", path, { sessionId, key: "create", goal: task });
    const run = { key: "first-run", projectId, task };
    await api("POST", `/api/sessions/${sessionId}/runs`, run);
    go(sessionPath(sessionId));
  };

  return (
    <div>
      <h3>Sessions</h3>
      <TaskForm workspace={workspace} changes={changes} onStart={start} />
      <ul>
        {sessions.map((s) => (
          <li key={s.id}>
            <a className="goal" {...follow(sessionPath(s.id))}>
              {s.goal}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What Claude can work on in this workspace, and whether it can work at all. */
export function useProjects(workspaceId: string, changes = 0) {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [hasKey, setHasKey] = useState(true);
  const path = `/api/workspaces/${workspaceId}`;
  const load = () => {
    api<Project[]>("GET", `${path}/projects`).then(setProjects, () => {});
    api<Spending>("GET", `${path}/spending`).then(
      (spending) => setHasKey(spending.key !== null),
      () => {},
    );
  };
  useEffect(load, [path, changes]);
  const missing =
    projects?.length === 0
      ? "Connect a repository first."
      : !hasKey
        ? "Claude needs an Anthropic key first."
        : null;
  return { projects: projects ?? [], missing, load };
}

interface ProjectChoiceProps {
  projects: Project[];
  value: string | undefined;
  onChange: (id: string) => void;
}

export function ProjectChoice({
  projects,
  value,
  onChange,
}: ProjectChoiceProps) {
  return (
    <label>
      Repository
      <select value={value ?? ""} onChange={(e) => onChange(e.target.value)}>
        {projects.map((p) => (
          <option key={p.id} value={p.id}>
            {p.fullName}
          </option>
        ))}
      </select>
    </label>
  );
}

interface TaskFormProps extends SessionsProps {
  onStart: (projectId: string, task: string) => Promise<void>;
}

function TaskForm({ workspace, changes, onStart }: TaskFormProps) {
  const { projects, missing, load } = useProjects(workspace.id, changes);
  const [projectId, setProjectId] = useState("");
  const [task, setTask] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const chosen = projects.find((p) => p.id === projectId) ?? projects[0];
  const ready = chosen && !missing && !busy;
  return (
    <form
      className="stack"
      onFocus={load} // someone else may have changed something
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        setBusy(true);
        setProblem("");
        onStart(chosen.id, task)
          .catch((error) => setProblem(messageOf(error)))
          .finally(() => setBusy(false));
      }}
    >
      <label>
        Task for Claude
        <textarea
          value={task}
          onChange={(e) => setTask(e.target.value)}
          rows={3}
          maxLength={20_000}
          required
        />
      </label>
      <ProjectChoice
        projects={projects}
        value={chosen?.id}
        onChange={setProjectId}
      />
      <button disabled={!ready}>Start session</button>
      {missing && <p>{missing}</p>}
      {problem && <p role="alert">{problem}</p>}
    </form>
  );
}
