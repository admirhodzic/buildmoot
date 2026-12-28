import { useCallback, useEffect, useState } from "react";
import {
  MAX_INSTRUCTIONS,
  type Checkout,
  type Project,
  type ProjectSettings,
  hasRole,
  type RepositoryChoices,
  type Role,
  type Workspace,
} from "@buildmoot/shared";
import { api, messageOf } from "./api.ts";
import { Action, confirmed, Pill } from "./ui.tsx";

const STATUS: Record<Checkout["status"], string> = {
  queued: "Waiting for a runner…",
  running: "Opening in a sandbox…",
  ready: "Opens in a sandbox",
  failed: "Did not open",
};
const TONES = {
  queued: "busy",
  running: "busy",
  ready: "good",
  failed: "bad",
} as const;
const isActive = (p: Project) =>
  p.checkout?.status === "queued" || p.checkout?.status === "running";

interface ProjectsProps {
  workspace: Workspace;
  choosing: boolean;
}

export function Projects({ workspace, choosing }: ProjectsProps) {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [problem, setProblem] = useState("");
  const { role } = workspace;
  const path = `/api/workspaces/${workspace.id}/projects`;

  const load = useCallback(
    () =>
      api<Project[]>("GET", path).then(setProjects, (e) =>
        setProblem(messageOf(e)),
      ),
    [path],
  );
  useEffect(() => void load(), [load]);

  // Follows a checkout until it ends.
  const active = projects?.some(isActive) ?? false;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void load(), 2000);
    return () => clearInterval(timer);
  }, [active, load]);

  const act = async (method: string, url: string, body?: object) => {
    setProblem("");
    try {
      await api(method, url, body);
    } catch (error) {
      setProblem(messageOf(error));
    }
    await load();
  };

  return (
    <div className="stack">
      {problem && <p role="alert">{problem}</p>}
      {projects?.length === 0 && <p>No repositories are connected yet.</p>}
      {projects?.map((p) => (
        <ProjectCard key={p.id} project={p} role={role} act={act} />
      ))}
      {role === "admin" && projects && (
        <Connect
          connected={projects.map((p) => p.fullName)}
          choosing={choosing}
          onChoose={(githubId) => act("POST", path, { githubId })}
        />
      )}
    </div>
  );
}

interface CardProps {
  project: Project;
  role: Role;
  act: (method: string, url: string, body?: object) => Promise<void>;
}

function ProjectCard({ project, role, act }: CardProps) {
  const mayChange = hasRole(role, "maintainer");
  const { checkout } = project;
  const { setupCommand, checkCommand, autoReview, instructions } = project;
  const saved = { setupCommand, checkCommand, autoReview, instructions };
  const [draft, setDraft] = useState<ProjectSettings>(saved);
  const set = (news: Partial<ProjectSettings>) =>
    setDraft({ ...draft, ...news });
  const path = `/api/projects/${project.id}`;
  const changed = JSON.stringify(draft) !== JSON.stringify(saved);
  return (
    <article className="card">
      <div className="row">
        <h3>{project.fullName}</h3>
        {role === "admin" && (
          <Action
            look="ghost"
            onClick={async () => {
              const question = {
                title: `Disconnect ${project.fullName}?`,
                text: "The repository on GitHub is not changed.",
                action: "Disconnect",
              };
              if (await confirmed(question)) await act("DELETE", path);
            }}
          >
            Disconnect
          </Action>
        )}
      </div>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void act("PUT", path, draft);
        }}
      >
        <label>
          Setup command
          <input
            className="code"
            value={draft.setupCommand}
            onChange={(e) => set({ setupCommand: e.target.value })}
            placeholder="npm ci"
            readOnly={!mayChange}
            maxLength={2000}
            spellCheck={false}
          />
          <span className="help">
            Runs in every new sandbox, before the agent begins.
          </span>
        </label>
        <label>
          Check command
          <input
            className="code"
            value={draft.checkCommand}
            onChange={(e) => set({ checkCommand: e.target.value })}
            placeholder="npm test"
            readOnly={!mayChange}
            maxLength={2000}
            spellCheck={false}
          />
          <span className="help">
            Has to succeed before approved work is merged into a session.
          </span>
        </label>
        <label>
          Instructions for all agents
          <textarea
            value={draft.instructions}
            onChange={(e) => set({ instructions: e.target.value })}
            rows={3}
            placeholder="Add a line to CHANGELOG.md for every change that users notice."
            readOnly={!mayChange}
            maxLength={MAX_INSTRUCTIONS}
          />
          <span className="help">
            Every agent that works on this repository gets them, on top of its
            own and of what AGENTS.md says.
          </span>
        </label>
        <label className="choice">
          <input
            type="checkbox"
            className="switch"
            checked={draft.autoReview}
            disabled={!mayChange}
            onChange={(e) => set({ autoReview: e.target.checked })}
          />
          <span>
            Let another agent review finished work
            <span className="help">
              Each review is a run of its own, and costs about as much as a
              small task.
            </span>
          </span>
        </label>
        {changed && mayChange && (
          <div className="buttons">
            <button className="button primary">Save</button>
            <Action look="ghost" onClick={() => setDraft(saved)}>
              Cancel
            </Action>
          </div>
        )}
      </form>
      <div className="row">
        <span aria-live="polite">
          <Pill tone={checkout ? TONES[checkout.status] : "quiet"}>
            {checkout ? STATUS[checkout.status] : "Not tried yet"}
            {checkout?.commit && ` at ${checkout.commit.slice(0, 7)}`}
          </Pill>
        </span>
        {hasRole(role, "editor") && (
          <Action
            disabled={isActive(project) || changed}
            onClick={() => act("POST", `${path}/checkouts`)}
          >
            Try in a sandbox
          </Action>
        )}
      </div>
      {checkout?.problem && <p role="alert">{checkout.problem}</p>}
      {checkout?.output && (
        <details open={checkout.status === "failed"}>
          <summary>Setup output</summary>
          <pre tabIndex={0}>{checkout.output}</pre>
        </details>
      )}
    </article>
  );
}

interface ConnectProps {
  connected: string[];
  /** The person has just come back from GitHub. */
  choosing: boolean;
  onChoose: (githubId: number) => Promise<void>;
}

function Connect({ connected, choosing, onChoose }: ConnectProps) {
  const [list, setList] = useState<RepositoryChoices | null>(null);
  useEffect(() => {
    api<RepositoryChoices>("GET", "/api/repositories").then(setList, () => {});
  }, []);
  const choices =
    list?.choices.filter((c) => !connected.includes(c.fullName)) ?? [];
  return (
    <details className="card" open={choosing || connected.length === 0}>
      <summary>Connect a repository</summary>
      <ul className="rows">
        {choices.map((c) => (
          <li key={c.githubId}>
            <span className="name">{c.fullName}</span>
            <Action onClick={() => onChoose(c.githubId)}>Connect</Action>
          </li>
        ))}
      </ul>
      {choosing && choices.length === 0 && (
        <p>
          GitHub listed no other repositories that you can write to and
          Buildmoot can reach.
        </p>
      )}
      <p>
        <a className="button plain" href="/auth/github/repositories">
          Find my repositories
        </a>
      </p>
      {list?.installUrl && (
        <p>
          Not listed?{" "}
          <a href={list.installUrl}>
            Choose what Buildmoot can reach on GitHub
          </a>
        </p>
      )}
    </details>
  );
}
