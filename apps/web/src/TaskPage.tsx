import { useState } from "react";
import { Changes } from "./Changes.tsx";
import { useSession } from "./context.ts";
import type { Run } from "./conversation.ts";
import { follow, sessionPath } from "./navigation.ts";
import { Facts, Made, statusOf, Steps } from "./RunCard.tsx";
import { Owner, OwnerMenu } from "./RunOwner.tsx";
import { LABELS, TaskEditor } from "./TaskForm.tsx";
import {
  clashesOf,
  isFinished,
  needsApproval,
  stageOf,
  type Stage,
  type Task,
} from "./tasks.ts";
import { ApprovePlan } from "./Tasks.tsx";
import { AgentText } from "./Text.tsx";
import {
  Action,
  Avatar,
  confirmed,
  LongText,
  Menu,
  Pill,
  plural,
  StagePill,
  Time,
} from "./ui.tsx";
import { Review } from "./Review.tsx";
import { ProjectChoice } from "./Sessions.tsx";

const allOf = new Intl.ListFormat("en");

/** Everything about one task: what to decide now, what was changed, and what it says. */
export function TaskPage({ id }: { id: string }) {
  const session = useSession();
  const { list, details, nameOf, send, runsOf, canWork } = session;
  const { tasks, removed } = list;
  const [isEditing, setEditing] = useState(false);
  const index = tasks.findIndex((t) => t.id === id);
  const task = tasks[index];
  const back = (
    <a
      {...follow(sessionPath(details.id, { name: "tasks" }))}
      className="back-link"
    >
      All tasks
    </a>
  );
  if (isEditing && canWork)
    return (
      <section className="stack" aria-label="Edit task">
        <h2>Edit task</h2>
        <TaskEditor task={task} onClose={() => setEditing(false)} />
      </section>
    );
  if (!task)
    return (
      <div className="stack">
        {back}
        <p className="empty">
          {removed.has(id)
            ? `${nameOf(removed.get(id))} removed this task.`
            : "This task is not there."}
        </p>
      </div>
    );
  const runs = runsOf(id);
  const run = runs.at(-1);
  const stage = stageOf(task, run);
  const move = (to: number) => {
    const rest = tasks.toSpliced(index, 1);
    return send(`tasks/${id}/move`, {
      before: rest[to]?.id ?? null,
      next: tasks[index + 1]?.id ?? null,
    });
  };
  const remove = async () => {
    const question = {
      title: `Remove “${task.title}”?`,
      text: "It disappears for everyone in this session.",
      action: "Remove",
    };
    if (
      (await confirmed(question)) &&
      (await send(`tasks/${id}/remove`, { version: task.version }))
    )
      session.show({ name: "tasks" });
  };
  const earlier = runs.slice(0, -1).toReversed();
  return (
    <article className="stack task-page">
      <div className="row">
        {back}
        {canWork && (
          <div className="buttons">
            <Action icon="edit" look="ghost" onClick={() => setEditing(true)}>
              Edit
            </Action>
            <Menu label="More about this task">
              <button
                disabled={index === 0}
                onClick={() => void move(index - 1)}
              >
                Move up
              </button>
              <button
                disabled={index === tasks.length - 1}
                onClick={() => void move(index + 1)}
              >
                Move down
              </button>
              {!task.status && (
                <button className="danger" onClick={() => void remove()}>
                  Remove
                </button>
              )}
            </Menu>
          </div>
        )}
      </div>
      <header>
        <h2>
          {index + 1}. {task.title}
        </h2>
        <span role="status">
          <StagePill stage={stage} isCode={!run || Boolean(run.repository)} />
        </span>
      </header>
      <NextStep {...{ task, stage, runs }} />
      {run?.changes && !run.reviews && <Changes key={run.runId} run={run} />}
      <TaskText task={task} />
      {earlier.length > 0 && (
        <section className="stack">
          <h3>Earlier runs</h3>
          {earlier.map((run) => (
            <EarlierRun key={run.runId} run={run} />
          ))}
        </section>
      )}
      <p className="help">
        {task.version > 1 ? "Changed" : "Added"} by {nameOf(task.by)},{" "}
        <Time at={task.at} />
        {task.approved?.version === task.version &&
          ` · Approved by ${nameOf(task.approved.by)}`}
      </p>
    </article>
  );
}

interface NextStepProps {
  task: Task;
  stage: Stage;
  runs: Run[];
}

/** What happens now or what a person has to do, with the buttons for it. */
function NextStep({ task, stage, runs }: NextStepProps) {
  const session = useSession();
  const {
    list,
    details,
    nameOf,
    send,
    projects,
    project,
    missingFor,
    canWork,
  } = session;
  const { tasks } = list;
  const run = runs.at(-1);
  const isOpen = needsApproval(task);
  const others = tasks.filter(needsApproval).length > 1;
  const waiting = tasks.filter(
    (t) => task.waitsFor.includes(t.id) && !isFinished(t),
  );
  const names = allOf.format(
    waiting.map((t) => `${tasks.indexOf(t) + 1}. “${t.title}”`),
  );
  const approval = isOpen && (
    <>
      <ApprovePlan />
      {others && canWork && (
        <p className="help">
          This approves everything in the plan that is not approved yet.{" "}
          <a {...follow(sessionPath(details.id, { name: "tasks" }))}>
            Look at the tasks
          </a>
        </p>
      )}
    </>
  );

  if (stage === "queued" || stage === "working")
    return (
      <div className="decision" data-tone="busy">
        <div className="row">
          <strong>
            {stage === "queued"
              ? `Waiting for a free place. At most three runs work at once in a workspace.`
              : `${run!.agent} is ${run!.because === "conflict" ? "resolving the conflict" : run!.revises ? "improving this" : "working on this"}`}
          </strong>
          <span className="row">
            <Owner run={run!} />
            <Facts run={run!} />
          </span>
        </div>
        <Setback run={run!} runs={runs} />
        <Steps run={run!} />
        <div className="buttons">
          {!run!.stopping && session.maySteer(run!) && (
            <Action icon="chat" onClick={() => session.writeTo(run!)}>
              Message {run!.agent}
            </Action>
          )}
          {session.maySteer(run!) && (
            <Action
              look="ghost"
              disabled={run!.stopping}
              onClick={() => send(`runs/${run!.runId}/stop`)}
            >
              {run!.stopping ? "Stopping…" : "Stop this run"}
            </Action>
          )}
          <OwnerMenu run={run!} />
        </div>
      </div>
    );
  if (stage === "approved" || stage === "merging") {
    const { by, at } = run!.approval!;
    return (
      <div className="decision" data-tone="busy">
        <p>
          <strong>
            {stage === "merging"
              ? "Merging it with the session’s code and running the checks."
              : "Waiting for its turn to be merged."}
          </strong>{" "}
          Approved by {nameOf(by)}, <Time at={at} />.
        </p>
        {canWork && (
          <div className="buttons">
            <Action
              icon="undo"
              onClick={() => send(`runs/${run!.runId}/withdraw`)}
            >
              Take back the approval
            </Action>
          </div>
        )}
      </div>
    );
  }
  if (stage === "done") {
    const merge = run?.merge;
    const { result } = merge ?? {};
    return (
      <div className="decision" data-tone="good">
        <p>
          <strong>
            {run && !run.repository
              ? "Done."
              : run?.end?.code === "included" || (merge && !hasChanges(merge))
                ? "Done. There was nothing to merge."
                : "This is part of the session’s code."}
          </strong>{" "}
          {result === "joined" && merge?.by && (
            <>
              Approved by {nameOf(merge.by)}, <Time at={merge.at} />.
              {merge.result === "joined" && merge.checked && " Checks passed."}
            </>
          )}
        </p>
        {run?.answer && <AgentText text={run.answer} />}
        {run && <Made run={run} />}
      </div>
    );
  }
  if (
    stage !== "draft" &&
    stage !== "todo" &&
    stage !== "scheduled" &&
    stage !== "failed" &&
    stage !== "stopped"
  )
    return (
      <>
        <Setback run={run!} runs={runs} />
        <Review key={run!.runId} task={task} run={run!} stage={stage} />
      </>
    );

  const agent = details.agents.find((a) => a.id === task.agentId);
  const obstacle = !agent
    ? "Choose an agent for this task first. Press Edit to do that."
    : missingFor(agent);
  if (stage === "scheduled")
    return (
      <>
        {approval}
        <div className="decision">
          <p>
            {isOpen ? "Once approved, starts" : "Starts"} by itself when{" "}
            {names || "it can"} {waiting.length > 1 ? "are" : "is"}{" "}
            {project === null ? "done" : "merged"}. {nameOf(task.startBy)} asked
            for that.
          </p>
          {canWork && (
            <div className="buttons">
              <Action onClick={() => send(`tasks/${task.id}/cancel-start`)}>
                Do not start it
              </Action>
            </div>
          )}
        </div>
      </>
    );
  return (
    <>
      {approval}
      {(!isOpen || run) && (
        <div className="decision" data-tone={stage === "failed" ? "bad" : ""}>
          {run && (
            <p>
              <strong>
                {stage === "failed"
                  ? `${run.agent}’s run failed.`
                  : `${run.stoppedBy ? nameOf(run.stoppedBy) : "Someone"} stopped ${run.agent}.`}
              </strong>{" "}
              {run.end?.problem}
            </p>
          )}
          {run && <Made run={run} />}
          {run && <Setback run={run} runs={runs} />}
          {task.startProblem && (
            <p role="alert">
              This did not start by itself. {task.startProblem}
            </p>
          )}
          {!run && !obstacle && !canWork && (
            <p>
              {waiting.length
                ? `Waits for ${names}.`
                : "Nobody has started this yet."}
            </p>
          )}
          {!run && !obstacle && canWork && (
            <p>
              {waiting.length
                ? `Waits for ${names}. You can start it now, and it begins by itself after that.`
                : `${agent!.name} can start on this ${project === null ? "with a copy of the session’s files" : `in its own copy of ${project?.fullName ?? "the code"}`}.`}
            </p>
          )}
          {obstacle && canWork && <p>{obstacle}</p>}
          {canWork && project === undefined && projects.length > 0 && (
            <ProjectChoice
              projects={projects}
              value={undefined}
              onChange={session.setProject}
            />
          )}
          {!isOpen && canWork && (
            <div className="buttons">
              <Action
                icon="play"
                look="primary"
                disabled={obstacle !== null || project === undefined}
                onClick={() =>
                  send(`tasks/${task.id}/start`, {
                    version: task.version,
                    projectId: project?.id ?? null,
                  })
                }
              >
                {waiting.length
                  ? "Start when possible"
                  : run
                    ? "Start again"
                    : "Start"}
              </Action>
            </div>
          )}
        </div>
      )}
    </>
  );
}

const hasChanges = (merge: NonNullable<Run["merge"]>) =>
  merge.result === "joined" && merge.changes !== null;

/** Why Buildmoot gave the earlier work back to its agent. */
function Setback({ run, runs }: { run: Run; runs: Run[] }) {
  // A run that failed and was tried again has the same reason.
  const before = runs.find((r) => r.runId === run.revises);
  const merge = before?.merge;
  if (merge?.result === "conflict")
    return (
      <p className="note">
        The version before this conflicted with newer code in{" "}
        {allOf.format(merge.files)}. {run.agent} resolves that here.
      </p>
    );
  if (merge?.result !== "checks") return null;
  return (
    <div className="note">
      <p>
        The version before this did not pass the checks together with the
        session’s code.
      </p>
      <CheckOutput output={merge.output} />
    </div>
  );
}

export const CheckOutput = ({ output }: { output: string }) => (
  <details>
    <summary>Output of the checks</summary>
    <pre tabIndex={0}>{output || "No output"}</pre>
  </details>
);

/** What a person asked for. */
function TaskText({ task }: { task: Task }) {
  const { list, details, nameOf } = useSession();
  const { tasks } = list;
  const agent = details.agents.find((a) => a.id === task.agentId);
  const waitsFor = tasks.flatMap((t, i) =>
    task.waitsFor.includes(t.id) ? [`${i + 1}. “${t.title}”`] : [],
  );
  return (
    <section className="stack">
      <h3>Task</h3>
      {task.description && <LongText text={task.description} />}
      {task.checks.length > 0 && (
        <div>
          <strong>{LABELS.checks}</strong>
          <ul className="bullets">
            {task.checks.map((check, i) => (
              <li key={i}>{check}</li>
            ))}
          </ul>
        </div>
      )}
      <dl className="properties">
        <div>
          <dt>{LABELS.responsible}</dt>
          <dd>{nameOf(task.responsible)}</dd>
        </div>
        <div>
          <dt>{LABELS.agentId}</dt>
          <dd>
            {agent?.name ??
              (task.agentId
                ? `${nameOf(task.agentId)} (removed)`
                : "Not chosen")}
          </dd>
        </div>
        {waitsFor.length > 0 && (
          <div>
            <dt>{LABELS.waitsFor}</dt>
            <dd>{allOf.format(waitsFor)}</dd>
          </div>
        )}
        {task.files.length > 0 && (
          <div>
            <dt>Expected files</dt>
            <dd>
              {task.files.map((file, i) => (
                <span key={i}>
                  {i > 0 && ", "}
                  <code>{file}</code>
                </span>
              ))}
            </dd>
          </div>
        )}
      </dl>
      {clashesOf(task, tasks).map((other) => (
        <p key={other.task.id} role="note" className="note" data-tone="ask">
          {task.status === "active" && other.task.status === "active"
            ? "At work at the same time and"
            : "Could run at the same time and is"}{" "}
          expected to touch the same files as {tasks.indexOf(other.task) + 1}. “
          {other.task.title}”: {allOf.format(other.files)}. The one that is
          merged later may have a conflict, which its agent then resolves.
        </p>
      ))}
    </section>
  );
}

function EarlierRun({ run }: { run: Run }) {
  const [status, tone] = statusOf(run, true);
  const { merge } = run;
  return (
    <details className="earlier">
      <summary>
        <Avatar name={run.agent} isAgent />
        <span>{run.agent}</span>
        <Pill tone={merge && merge.result !== "joined" ? "bad" : tone}>
          {merge?.result === "conflict"
            ? "Conflict"
            : merge?.result === "checks"
              ? "Checks failed"
              : status}
        </Pill>
        <Facts run={run} />
        <Time at={run.at} />
      </summary>
      <div className="stack">
        {run.end?.problem && <p role="alert">{run.end.problem}</p>}
        {run.answer && <AgentText text={run.answer} />}
        <Made run={run} />
        <Steps run={run} />
        {merge?.result === "checks" && <CheckOutput output={merge.output} />}
        {run.reviewedBy.some((r) => r.findings.length) && (
          <p className="help">
            Reviews found{" "}
            {plural(
              run.reviewedBy.reduce((n, r) => n + r.findings.length, 0),
              "problem",
            )}
            .
          </p>
        )}
        {run.changes && <Changes run={run} startsClosed />}
      </div>
    </details>
  );
}
