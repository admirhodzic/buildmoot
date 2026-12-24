import { useCallback, useEffect, useState } from "react";
import type {
  Checkout,
  Project,
  RepositoryChoices,
  Workspace,
} from "@buildmoot/shared";
import { api, messageOf } from "./api.ts";

const STATUS: Record<Checkout["status"], string> = {
  queued: "Waiting for a runner…",
  running: "Opening in a sandbox…",
  ready: "Opens in a sandbox",
  failed: "Did not open",
};
const isActive = (p: Project) =>
  p.checkout?.status === "queued" || p.checkout?.status === "running";

interface ProjectsProps {
  workspace: Workspace;
  choosing: boolean;
  onChange: () => void;
}

export function Projects({ workspace, choosing, onChange }: ProjectsProps) {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [problem, setProblem] = useState("");
  const isOwner = workspace.role === "owner";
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
    onChange();
    await load();
  };

  return (
    <div>
      {problem && <p role="alert">{problem}</p>}
      {projects?.length === 0 && <p>No repositories are connected yet.</p>}
      {projects?.map((p) => (
        <ProjectCard key={p.id} project={p} isOwner={isOwner} act={act} />
      ))}
      {isOwner && projects && (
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
  isOwner: boolean;
  act: (method: string, url: string, body?: object) => Promise<void>;
}

function ProjectCard({ project, isOwner, act }: CardProps) {
  const { checkout } = project;
  const [command, setCommand] = useState(project.setupCommand);
  const path = `/api/projects/${project.id}`;
  const changed = command !== project.setupCommand;
  return (
    <article>
      <div className="row">
        <h3>{project.fullName}</h3>
        {isOwner && (
          <button
            onClick={() => {
              if (
                confirm(
                  `Disconnect ${project.fullName}? The repository on GitHub is not changed.`,
                )
              )
                void act("DELETE", path);
            }}
          >
            Disconnect
          </button>
        )}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void act("PUT", path, { setupCommand: command });
        }}
      >
        <label>
          Setup command
          <input
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            placeholder="npm ci"
            readOnly={!isOwner}
            maxLength={2000}
            spellCheck={false}
          />
        </label>
        {changed && <button>Save</button>}
      </form>
      <div className="row">
        <span aria-live="polite" data-state={checkout?.status}>
          {checkout ? STATUS[checkout.status] : "Not tried yet"}
          {checkout?.commit && ` at ${checkout.commit.slice(0, 7)}`}
        </span>
        <button
          disabled={isActive(project) || changed}
          onClick={() => void act("POST", `${path}/checkouts`)}
        >
          Try in a sandbox
        </button>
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
    <details open={choosing}>
      <summary>Connect a repository</summary>
      <ul>
        {choices.map((c) => (
          <li key={c.githubId} className="row">
            <span>{c.fullName}</span>
            <button onClick={() => void onChoose(c.githubId)}>Connect</button>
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
        <a href="/auth/github/repositories">Find my repositories</a>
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
