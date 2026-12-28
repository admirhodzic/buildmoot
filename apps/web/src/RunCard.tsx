import { useState } from "react";
import { dollars } from "@buildmoot/shared";
import { Diffstat } from "./Changes.tsx";
import { useSession } from "./context.ts";
import { workOf, type Run, type Tool } from "./conversation.ts";
import { FileChips } from "./Files.tsx";
import { Icon } from "./icons.tsx";
import { follow, sessionPath } from "./navigation.ts";
import { nameOf } from "./recipient.ts";
import { Owner, OwnerMenu } from "./RunOwner.tsx";
import { AgentText } from "./Text.tsx";
import {
  Action,
  Avatar,
  duration,
  Pill,
  plural,
  Time,
  type Tone,
} from "./ui.tsx";

/** How a run itself stands, whatever people make of its work. */
export function statusOf(
  { end, stopping, hasStarted, isTaken }: Run,
  isShort = false,
): [string, Tone] {
  if (end?.status === "done") return ["Finished", "good"];
  if (end)
    return end.status === "failed" ? ["Failed", "bad"] : ["Stopped", "quiet"];
  if (stopping) return ["Stopping…", "busy"];
  if (!isTaken)
    return [isShort ? "In line" : "Waiting for a free place", "busy"];
  return [
    hasStarted ? "Working" : isShort ? "Starting" : "Preparing the sandbox",
    "busy",
  ];
}

/** One run in the conversation. What came of it is on the page of its task. */
export function RunCard({ run }: { run: Run }) {
  const session = useSession();
  const { list, details } = session;
  const { end, answer, agent } = run;
  const [status, tone] = statusOf(run);
  const reviewed =
    run.reviews &&
    session.conversation.runs.find((r) => r.runId === run.reviews);
  const taskId = reviewed ? reviewed.taskId : run.taskId;
  const work = workOf(run);
  const isWaiting = work === "review" || work === "asks";
  return (
    <article className="run-card" aria-label={`${agent}: ${status}`}>
      <Avatar name={agent} isAgent />
      <div>
        <p className="author">
          <strong>{agent}</strong>
          {reviewed ? (
            <span>
              {end ? "reviewed" : "is reviewing"}{" "}
              <a
                {...follow(
                  sessionPath(details.id, { name: "task", id: taskId! }),
                )}
              >
                {nameOf(reviewed, list.tasks)}
              </a>
            </span>
          ) : (
            <span>{run.plan ? "drafts a plan" : nameOf(run, list.tasks)}</span>
          )}
          <Time at={run.at} />
        </p>
        <Steps run={run} />
        {answer && <AgentText text={answer} />}
        <Made run={run} />
        {end?.problem && (
          <p role="alert" className="text">
            {end.problem}
          </p>
        )}
        {run.plan && end?.status === "done" && (
          <p>
            {end.tasks
              ? `Drafted ${plural(end.tasks, "task")}. Nothing starts before a person approves the plan.`
              : "No tasks were drafted. To answer, ask for a plan again and say what the agent should know."}
          </p>
        )}
        {reviewed && end?.status === "done" && (
          <p>
            {run.findings.length
              ? `Found ${plural(run.findings.length, "problem")}.`
              : "Found no problems."}
          </p>
        )}
        <div className="run-foot">
          <span role="status">
            <Pill tone={tone}>{status}</Pill>
          </span>
          {!run.reviews && !run.plan && run.changes && (
            <Diffstat changes={run.changes} />
          )}
          <Facts run={run} />
          <Owner run={run} />
          <span className="space" />
          {run.canRetry && session.canWork && (
            <Action onClick={() => session.send(`runs/${run.runId}/retry`)}>
              Try again
            </Action>
          )}
          {!end && !run.stopping && !run.reviews && session.maySteer(run) && (
            <Action look="ghost" onClick={() => session.writeTo(run)}>
              Message
            </Action>
          )}
          {!end && session.maySteer(run) && (
            <Action
              look="ghost"
              disabled={run.stopping}
              onClick={() => session.send(`runs/${run.runId}/stop`)}
            >
              Stop
            </Action>
          )}
          <OwnerMenu run={run} />
          {run.plan && end?.status === "done" && Boolean(end.tasks) && (
            <Action onClick={() => session.show({ name: "tasks" })}>
              Look at the plan
            </Action>
          )}
          {taskId && end && !run.plan && (
            <Action
              look={isWaiting && session.canWork ? "primary" : "plain"}
              onClick={() => session.show({ name: "task", id: taskId })}
            >
              {isWaiting && session.canWork
                ? work === "asks"
                  ? "Answer"
                  : "Review work"
                : "Open task"}
            </Action>
          )}
        </div>
      </div>
    </article>
  );
}

/** The files that an agent left, and those that it could not leave. */
export const Made = ({ run: { made, end } }: { run: Run }) => (
  <>
    <FileChips files={made} />
    {end?.unsaved && (
      <div className="note" data-tone="ask">
        <p>Not everything that the agent made could be saved:</p>
        <ul className="bullets">
          {end.unsaved.map(({ name, problem }, i) => (
            <li key={i}>
              {name}: {problem}
            </li>
          ))}
        </ul>
      </div>
    )}
  </>
);

/** What a run cost and how long it took. */
export const Facts = ({ run: { cost, limit, end } }: { run: Run }) => (
  <span
    className="help"
    title={limit === undefined ? undefined : `Limit: ${dollars(limit)}`}
  >
    {dollars(cost)}
    {end?.sandboxSeconds !== undefined && ` · ${duration(end.sandboxSeconds)}`}
  </span>
);

/** How many steps are shown without asking while the agent works. */
const LATEST = 3;

/** What the agent does. Only the latest steps while it works, and none after that, unless asked for. */
export function Steps({ run: { steps, end } }: { run: Run }) {
  const [isOpen, setOpen] = useState(false);
  if (!steps.length) return null;
  const shown = isOpen ? steps : end ? [] : steps.slice(-LATEST);
  const hidden = steps.length - shown.length;
  const first = steps.length - shown.length;
  return (
    <div className="steps">
      {(hidden > 0 || isOpen) && (
        <button
          className="link"
          aria-expanded={isOpen}
          onClick={() => setOpen(!isOpen)}
        >
          {isOpen
            ? "Hide steps"
            : shown.length
              ? `Show ${plural(hidden, "earlier step")}`
              : `Show ${plural(steps.length, "step")}`}
        </button>
      )}
      {shown.map((step, i) =>
        typeof step === "string" ? (
          <AgentText key={first + i} text={step} />
        ) : (
          <ToolStep key={step.toolId} tool={step} isOver={end !== undefined} />
        ),
      )}
    </div>
  );
}

function ToolStep({ tool, isOver }: { tool: Tool; isOver: boolean }) {
  const isRunning = tool.status === "running" && !isOver;
  return (
    <details className="tool">
      <summary>
        {isRunning ? (
          <span className="dot" />
        ) : (
          <Icon name={tool.status === "failed" ? "close" : "check"} />
        )}
        <code>{tool.title}</code>
        {isRunning && <span className="hidden-text">at work</span>}
        {tool.status === "failed" && <span className="failed">failed</span>}
      </summary>
      <pre tabIndex={0}>{tool.output || "No output"}</pre>
    </details>
  );
}
