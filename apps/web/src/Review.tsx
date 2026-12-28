import { useId, useState } from "react";
import { useSession } from "./context.ts";
import type { Finding, Run } from "./conversation.ts";
import { Made, Steps } from "./RunCard.tsx";
import type { Stage, Task } from "./tasks.ts";
import { CheckOutput } from "./TaskPage.tsx";
import { AgentText } from "./Text.tsx";
import { Action, Avatar, Pill, plural } from "./ui.tsx";

interface ReviewProps {
  task: Task;
  run: Run;
  stage: Stage;
}

/** Where a person approves finished work or sends it back. */
export function Review({ task, run, stage }: ReviewProps) {
  const { details, conversation, send, canWork } = useSession();
  const { agent: name, runId, merge, reviewedBy } = run;
  const asks = run.end?.asks === true;
  // Whoever has the task now gets it back.
  const next =
    details.agents.find((a) => a.id === task.agentId)?.name ?? run.agent;
  const review = reviewedBy.at(-1);
  const open = reviewedBy.flatMap((r) =>
    r.findings.filter((f) => f.state === "open"),
  );
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const chosen = open.filter((f) => !skipped.has(f.id));
  const [isWriting, setWriting] = useState(asks);
  const [text, setText] = useState("");
  const isStale =
    review?.end &&
    [...conversation.code.values()]
      .flat()
      .some((step) => step.at > review.at && step.run !== run);
  const isReviewing = review && !review.end;
  const files = run.changes?.files ?? 0;
  return (
    <div className="decision" data-tone={merge ? "bad" : "ask"}>
      <h3>
        {merge?.result === "conflict"
          ? "This conflicts with newer code"
          : merge?.result === "checks"
            ? "This does not pass the checks"
            : merge?.result === "problem"
              ? "This could not be merged"
              : asks
                ? `${name} has a question`
                : canWork
                  ? `${name} finished. Your review is next.`
                  : `${name} finished. Someone has to review this.`}
      </h3>
      {merge?.result === "problem" && <p role="alert">{merge.problem}</p>}
      {merge?.result === "checks" && <CheckOutput output={merge.output} />}
      {merge?.result === "conflict" && canWork && (
        <p>
          Send it back, and {next} resolves the conflict in{" "}
          {merge.files.join(", ")}.
        </p>
      )}
      {run.answer && <AgentText text={run.answer} />}
      <Made run={run} />
      <Steps run={run} />

      {review && (
        <div className="review">
          <p className="author">
            <Avatar name={review.agent} isAgent />
            <span role="status">
              {isReviewing
                ? review.isTaken
                  ? `${review.agent} is reviewing this…`
                  : `${review.agent} will review this when a place is free.`
                : review.end?.status !== "done"
                  ? `${review.agent}’s review ${review.end?.status === "failed" ? "failed" : "was stopped"}.`
                  : review.findings.length
                    ? `${review.agent} found ${plural(review.findings.length, "problem")}`
                    : `${review.agent} found no problems. ${canWork ? "The decision is still yours." : "A person decides now."}`}
            </span>
          </p>
          {review.end?.problem && <p role="alert">{review.end.problem}</p>}
          {isStale && (
            <p className="help">
              Other work was merged after this review, so it did not see how
              both fit together.
            </p>
          )}
        </div>
      )}
      {reviewedBy.some((r) => r.findings.length) && (
        <ul className="findings">
          {reviewedBy.flatMap((r) =>
            r.findings.map((finding) => (
              <FindingRow
                key={finding.id}
                finding={finding}
                isChosen={!skipped.has(finding.id)}
                onChoose={(isChosen) => {
                  const now = new Set(skipped);
                  if (isChosen) now.delete(finding.id);
                  else now.add(finding.id);
                  setSkipped(now);
                }}
              />
            )),
          )}
        </ul>
      )}

      {canWork && isWriting && (
        <label>
          {asks ? "Your answer" : "What should be different?"}
          {chosen.length > 0 && (
            <span className="help">
              {" "}
              {next} also gets the {plural(chosen.length, "chosen problem")}.
            </span>
          )}
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={3}
            maxLength={20_000}
            autoFocus={!asks}
          />
        </label>
      )}
      {canWork && (
        <div className="buttons">
          {isWriting ? (
            <Action
              icon="send"
              look="primary"
              disabled={!text.trim() && !chosen.length}
              onClick={() =>
                send(`runs/${runId}/revise`, {
                  text,
                  findings: chosen.map((f) => f.id),
                })
              }
            >
              {asks ? `Answer ${next}` : `Send back to ${next}`}
            </Action>
          ) : (
            <Action
              icon="check"
              look={chosen.length ? "plain" : "primary"}
              disabled={stage === "conflict"}
              onClick={() => send(`runs/${runId}/approve`)}
            >
              {files ? "Approve and merge" : "Accept as done"}
            </Action>
          )}
          {isWriting ? (
            <>
              {asks ? (
                <Action onClick={() => send(`runs/${runId}/approve`)}>
                  {files ? "Approve as it is" : "Accept as done"}
                </Action>
              ) : (
                <Action look="ghost" onClick={() => setWriting(false)}>
                  Cancel
                </Action>
              )}
            </>
          ) : (
            <Action
              icon="undo"
              look={chosen.length ? "primary" : "plain"}
              onClick={() => setWriting(true)}
            >
              Send back
              {chosen.length > 0 && ` with ${plural(chosen.length, "problem")}`}
            </Action>
          )}
          {files > 0 && !isReviewing && !isWriting && (
            <Action look="ghost" onClick={() => send(`runs/${runId}/review`)}>
              {review ? "Review again" : "Ask for a review"}
            </Action>
          )}
        </div>
      )}
    </div>
  );
}

interface FindingRowProps {
  finding: Finding;
  /** Whether it goes back to the agent with the work. */
  isChosen: boolean;
  onChoose: (isChosen: boolean) => void;
}
function FindingRow({ finding, isChosen, onChoose }: FindingRowProps) {
  const { send, canWork } = useSession();
  const { id, file, line, text, state } = finding;
  const label = useId();
  const isOpen = state === "open";
  return (
    <li data-state={state}>
      {canWork && (
        <input
          type="checkbox"
          aria-labelledby={label}
          checked={isOpen && isChosen}
          disabled={!isOpen}
          onChange={(e) => onChoose(e.target.checked)}
        />
      )}
      <div id={label}>
        <code>
          {file}
          {line && `:${line}`}
        </code>
        <AgentText text={text} />
      </div>
      {isOpen && !canWork ? null : isOpen ? (
        <Action
          look="ghost"
          title="Nobody has to do anything about this"
          onClick={() => send(`findings/${id}/dismiss`)}
        >
          Dismiss
        </Action>
      ) : (
        <Pill>{state === "sent" ? "Sent back" : "Dismissed"}</Pill>
      )}
    </li>
  );
}
