import { useState } from "react";
import { dollars } from "@buildmoot/shared";
import { Changes } from "./Changes.tsx";
import type { Publication, Run, Tool } from "./conversation.ts";
import { PullRequest } from "./PullRequest.tsx";
import { AgentText } from "./Text.tsx";

function statusOf({ end, stoppedBy, commit }: Run, people: People): string {
  const by = stoppedBy ? ` by ${people[stoppedBy] ?? "someone"}` : "";
  if (end)
    return { done: "Done", stopped: `Stopped${by}`, failed: "Failed" }[
      end.status
    ];
  if (by) return `Being stopped${by}…`;
  return commit ? "Working…" : "Preparing the sandbox…";
}

const duration = (seconds: number) =>
  seconds < 60
    ? `${seconds} s`
    : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;

type People = Record<string, string>;
interface RunCardProps {
  sessionId: string;
  run: Run;
  /** Names by id. */
  people: People;
  isLatest: boolean;
  /** The newest pull request of the session. */
  pullRequest?: Publication;
  onRetry?: () => void;
}

/** One run. Its steps are shown while it works, and folded away once it has ended. */
export function RunCard({
  sessionId,
  run,
  people,
  isLatest,
  pullRequest,
  onRetry,
}: RunCardProps) {
  const { end, steps, answer } = run;
  const status = statusOf(run, people);
  const [choice, setChoice] = useState<boolean | null>(null);
  const isOpen = choice ?? !end;
  const stepsId = `steps-${run.runId}`;
  return (
    <article className="run" aria-label={`Claude: ${status}`}>
      <div className="row">
        <span className="run-status">
          <strong>Claude</strong>{" "}
          <span
            role="status"
            data-state={end && (end.status === "done" ? "ready" : end.status)}
          >
            {status}
          </span>
        </span>
        <button
          aria-expanded={isOpen}
          aria-controls={stepsId}
          onClick={() => setChoice(!isOpen)}
        >
          {isOpen ? "Hide steps" : `Show steps (${steps.length})`}
        </button>
      </div>
      <div id={stepsId} className="steps" hidden={!isOpen}>
        {steps.length === 0 && <p>{end ? "No steps." : "No steps yet."}</p>}
        {steps.map((step, i) =>
          typeof step === "string" ? (
            <AgentText key={i} text={step} />
          ) : (
            <ToolStep
              key={step.toolId}
              tool={step}
              isOver={end !== undefined}
            />
          ),
        )}
      </div>
      {answer && <AgentText text={answer} />}
      {end?.problem && (
        <p role="alert" className="text">
          {end.problem}
        </p>
      )}
      <Changes sessionId={sessionId} run={run} startsOpen={isLatest} />
      <PullRequest {...{ sessionId, run, people }} current={pullRequest} />
      <p className="help">
        Owner: {people[run.by] ?? "someone"} · {run.repository}
        {run.commit && ` from ${run.commit.slice(0, 7)}`}
        {run.continues && " with the earlier changes"}
        {` · ${dollars(run.cost)}`}
        {run.limit !== undefined && ` of ${dollars(run.limit)}`}
        {end?.sandboxSeconds !== undefined &&
          ` · ${duration(end.sandboxSeconds)} in the sandbox`}
      </p>
      {onRetry && (
        <div className="buttons">
          <button onClick={onRetry}>Retry</button>
        </div>
      )}
    </article>
  );
}

function ToolStep({ tool, isOver }: { tool: Tool; isOver: boolean }) {
  return (
    <details>
      <summary data-state={tool.status}>
        <code>{tool.title}</code>
        {tool.status === "running" && !isOver && " …"}
        {tool.status === "failed" && " (failed)"}
      </summary>
      <pre tabIndex={0}>{tool.output || "No output"}</pre>
    </details>
  );
}
