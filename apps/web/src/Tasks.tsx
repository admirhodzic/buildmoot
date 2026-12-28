import { useEffect, useState } from "react";
import type { Agent } from "@buildmoot/shared";
import { useSession } from "./context.ts";
import { Icon } from "./icons.tsx";
import { follow, sessionPath } from "./navigation.ts";
import { ProjectChoice } from "./Sessions.tsx";
import { TaskEditor } from "./TaskForm.tsx";
import {
  asSeen,
  clashesOf,
  isFinished,
  needsApproval,
  stageOf,
  type Task,
} from "./tasks.ts";
import { Action, Avatar, plural, StagePill } from "./ui.tsx";

/** The session's tasks in their order. Each has a page of its own. */
export function Tasks({ isPlanning }: { isPlanning: boolean }) {
  const session = useSession();
  const { list, details, projects, project, missingFor, send, canWork } =
    session;
  const { tasks } = list;
  const [isAdding, setAdding] = useState(false);
  const done = tasks.filter(isFinished).length;
  const agentOf = (task: Task) =>
    details.agents.find((a) => a.id === task.agentId);
  /** Those that nobody has started yet, and that would start now or by themselves later. */
  const startable = tasks.filter((task) => {
    const agent = agentOf(task);
    return (
      !task.status &&
      !task.startBy &&
      !needsApproval(task) &&
      agent &&
      !missingFor(agent)
    );
  });
  const choice = canWork && projects.length > 0 && (
    <ProjectChoice
      projects={projects}
      value={project && project.id}
      onChange={session.setProject}
    />
  );
  return (
    <div className="stack" onFocus={session.reloadProjects}>
      {tasks.length === 0 ? (
        <div className="empty">
          <h2>{canWork ? "Plan the work" : "No tasks yet"}</h2>
          <p>
            {canWork
              ? "Let an agent draft the tasks, or add them yourself. To give an agent a single task, mention it in the conversation."
              : "Nobody has added tasks yet."}
          </p>
          {choice}
        </div>
      ) : (
        <div className="progress">
          <div className="row">
            <h2>
              {done} of {plural(tasks.length, "task")}{" "}
              {project === null ? "done" : "merged"}
            </h2>
            {choice}
          </div>
          <progress
            value={done}
            max={tasks.length}
            aria-label="Finished tasks"
          />
        </div>
      )}
      <ApprovePlan />
      {canWork && startable.length > 1 && (
        <div className="decision">
          <p>
            Up to three runs work at the same time in a workspace, each in its
            own copy of the {project === null ? "files" : "code"}. Tasks that
            wait for others start by themselves once those are{" "}
            {project === null ? "done" : "merged"}.
          </p>
          <div className="buttons">
            <Action
              icon="play"
              look="primary"
              disabled={project === undefined}
              onClick={() =>
                send("plan/start", {
                  tasks: asSeen(startable),
                  projectId: project?.id ?? null,
                })
              }
            >
              Start all {startable.length} tasks
            </Action>
          </div>
        </div>
      )}
      {tasks.length > 0 && (
        <ol className="task-list">
          {tasks.map((task, i) => (
            <Row key={task.id} task={task} number={i + 1} />
          ))}
        </ol>
      )}
      {!canWork ? null : isAdding ? (
        <section className="card" aria-label="New task">
          <h2>New task</h2>
          <TaskEditor onClose={() => setAdding(false)} />
        </section>
      ) : (
        <div className="buttons">
          <Action icon="plus" onClick={() => setAdding(true)}>
            Add a task
          </Action>
        </div>
      )}
      {canWork && (
        <PlanForm
          key={tasks.length ? "again" : "first"}
          agents={details.agents}
          isFirst={tasks.length === 0}
          hasGoal={details.goal.trim() !== ""}
          obstacleFor={(agent) =>
            missingFor(agent) ??
            (isPlanning ? "An agent is already drafting a plan." : null)
          }
          busy={project === undefined}
          isOnlyFiles={project === null}
          onAsk={async (agentId, text) => {
            const body = { projectId: project?.id ?? null, agentId, text };
            if (!(await send("plan", body))) return false;
            session.show({ name: "conversation" });
            return true;
          }}
        />
      )}
    </div>
  );
}

function Row({ task, number }: { task: Task; number: number }) {
  const { details, list, nameOf, runsOf } = useSession();
  const { tasks } = list;
  const run = runsOf(task.id).at(-1);
  const stage = stageOf(task, run);
  const agent = details.agents.find((a) => a.id === task.agentId);
  const waiting = tasks.flatMap((t, i) =>
    task.waitsFor.includes(t.id) && !isFinished(t) ? [i + 1] : [],
  );
  const clashes = clashesOf(task, tasks).length > 0;
  return (
    <li>
      <a {...follow(sessionPath(details.id, { name: "task", id: task.id }))}>
        <span className="number">{number}</span>
        <span className="title">
          <span>{task.title}</span>
          <span className="help">
            {nameOf(task.responsible)}
            {waiting.length > 0 && ` · Waits for ${waiting.join(", ")}`}
            {clashes && (
              <span className="clash">
                {" "}
                · <Icon name="alert" /> Same files as another task
              </span>
            )}
          </span>
        </span>
        <StagePill stage={stage} isCode={!run || Boolean(run.repository)} />
        {agent ? (
          <span title={agent.name}>
            <Avatar name={agent.name} isAgent />
            <span className="hidden-text">{agent.name}</span>
          </span>
        ) : (
          <span className="help">No agent</span>
        )}
      </a>
    </li>
  );
}

/** Asks for an approval of every task that has none as it is now. */
export function ApprovePlan() {
  const { list, me, send, canWork } = useSession();
  const unapproved = list.tasks.filter(needsApproval);
  // What someone else just changed has to be on the screen for a moment before it can be approved.
  const news = JSON.stringify(asSeen(unapproved.filter((t) => t.by !== me.id)));
  const [read, setRead] = useState(news);
  useEffect(() => {
    const timer = setTimeout(() => setRead(news), 2000);
    return () => clearTimeout(timer);
  }, [news]);
  if (!unapproved.length) return null;
  const isPartly = list.tasks.some((t) => t.approved);
  const n = unapproved.length;
  return (
    <div className="decision" data-tone="ask">
      <p>
        <strong>
          {isPartly
            ? `${plural(n, "task")} ${n === 1 ? "is" : "are"} not approved as ${n === 1 ? "it is" : "they are"} now.`
            : "This plan is a draft."}
        </strong>{" "}
        No agent starts on it before a person has approved it.
      </p>
      {canWork && (
        <div className="buttons">
          <Action
            icon="check"
            look="primary"
            disabled={read !== news}
            onClick={() => send("plan/approve", { tasks: asSeen(unapproved) })}
          >
            {isPartly
              ? `Approve ${n === 1 ? "this task" : `these ${n} tasks`}`
              : `Approve the plan`}
          </Action>
        </div>
      )}
    </div>
  );
}

interface PlanFormProps {
  agents: Agent[];
  /** Whether the session has no tasks yet. */
  isFirst: boolean;
  /** Whether the session has a goal. A chat does not, so people say what to plan. */
  hasGoal: boolean;
  /** Why this agent cannot plan now, or null. */
  obstacleFor: (agent: Agent) => string | null;
  busy: boolean;
  /** Whether there is no repository. */
  isOnlyFiles: boolean;
  /** Resolves to whether the agent was asked. */
  onAsk: (agentId: string, text: string) => Promise<boolean>;
}

/** Asks an agent to draft tasks. */
function PlanForm(props: PlanFormProps) {
  const { agents, isFirst, hasGoal, obstacleFor, busy, onAsk } = props;
  const { isOnlyFiles } = props;
  const [agentId, setAgentId] = useState("");
  const [text, setText] = useState("");
  const agent =
    agents.find((a) => a.id === agentId) ??
    agents.find((a) => !obstacleFor(a)) ??
    agents[0];
  if (!agent) return null;
  const obstacle = obstacleFor(agent);
  return (
    <details className="card" open={isFirst}>
      <summary>
        {isFirst
          ? "Let an agent draft the plan"
          : "Let an agent draft more tasks"}
      </summary>
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await onAsk(agent.id, text)) setText("");
        }}
      >
        <p className="help">
          The agent reads the {isOnlyFiles ? "session’s files" : "repository"}{" "}
          and proposes tasks. It changes nothing, and it counts as one run with
          the usual spending limit.
          {!isFirst &&
            " It can also redo tasks from an earlier draft that nobody has changed or approved, if you ask for that."}
        </p>
        <label>
          Agent
          <select value={agent.id} onChange={(e) => setAgentId(e.target.value)}>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          {hasGoal ? (
            <>
              What should it know, besides the session’s goal?{" "}
              <span className="help">(optional)</span>
            </>
          ) : (
            <>
              What should it plan?{" "}
              <span className="help">It does not see the conversation.</span>
            </>
          )}
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={2}
            maxLength={20_000}
            required={!hasGoal}
          />
        </label>
        {obstacle && <p className="help">{obstacle}</p>}
        <div className="buttons">
          <button
            className={isFirst ? "button primary" : "button plain"}
            disabled={busy || obstacle !== null}
          >
            Ask {agent.name} for a plan
          </button>
        </div>
      </form>
    </details>
  );
}
