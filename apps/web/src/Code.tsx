import { Diffstat, Patch } from "./Changes.tsx";
import { useSession } from "./context.ts";
import { published, type Step } from "./conversation.ts";
import { Icon } from "./icons.tsx";
import { follow, sessionPath } from "./navigation.ts";
import { PullRequest } from "./PullRequest.tsx";
import { nameOf } from "./recipient.ts";
import { Avatar, Pill, Time } from "./ui.tsx";

/** The session's code: all approved work, combined. */
export function Code() {
  const { conversation, list, details, nameOf: person } = useSession();
  const waiting = conversation.runs.filter((run) => run.approval);
  const all = [...conversation.code];
  return (
    <div className="stack">
      {all.length === 0 && (
        <div className="empty">
          <h2>No merged work yet</h2>
          <p>
            Once a person approves a task, its changes are merged here and
            checked. When the feature is ready, it goes to GitHub as one pull
            request.
          </p>
        </div>
      )}
      {waiting.length > 0 && (
        <section className="stack">
          <h3>Waiting to be merged</h3>
          <ul className="rows">
            {waiting
              .toSorted((a, b) => (a.approval!.at < b.approval!.at ? -1 : 1))
              .map((run) => (
                <li key={run.runId}>
                  <a
                    className="name"
                    {...follow(
                      sessionPath(details.id, {
                        name: "task",
                        id: run.taskId!,
                      }),
                    )}
                  >
                    {nameOf(run, list.tasks)}
                  </a>
                  <span className="help">
                    Approved by {person(run.approval!.by)}
                  </span>
                  <Pill tone="busy">
                    {run.approval!.isMerging ? "Merging" : "In line"}
                  </Pill>
                </li>
              ))}
          </ul>
        </section>
      )}
      {all.map(([repository, steps]) => (
        <Repository key={repository} {...{ repository, steps }} />
      ))}
    </div>
  );
}

function Repository(props: { repository: string; steps: Step[] }) {
  const { repository, steps } = props;
  const { details, list, nameOf: person } = useSession();
  const last = steps.at(-1)!;
  const { changes, commit, run } = last;
  const { count, pullRequest } = published(steps);
  return (
    <section className="stack">
      <div className="row">
        <h2>{repository}</h2>
        {changes && <Diffstat changes={changes} />}
      </div>
      <PullRequest
        key={run.runId}
        {...{ run, current: pullRequest, added: steps.length - count }}
      />
      <h3>Merged work</h3>
      <ol className="steps-merged">
        {steps.toReversed().map(({ run, by, at, checked }, i) => (
          <li key={run.runId}>
            <Icon name="branch" />
            <span className="name">
              {run.taskId ? (
                <a
                  {...follow(
                    sessionPath(details.id, { name: "task", id: run.taskId }),
                  )}
                >
                  {nameOf(run, list.tasks)}
                </a>
              ) : (
                nameOf(run, list.tasks)
              )}
              <span className="help">
                {by ? `Approved by ${person(by)}` : "Merged by itself"} ·{" "}
                <Time at={at} />
              </span>
            </span>
            {count > 0 && i < steps.length - count && (
              <Pill tone="quiet">Not on GitHub</Pill>
            )}
            {checked !== undefined && (
              <Pill tone={checked ? "good" : "quiet"}>
                {checked ? "Checks passed" : "No checks set"}
              </Pill>
            )}
            <Avatar name={run.agent} isAgent />
          </li>
        ))}
      </ol>
      {changes && changes.files > 0 && (
        <>
          <h3>All changes</h3>
          <Patch
            url={`/api/sessions/${details.id}/code/${run.runId}`}
            changes={changes}
            commit={commit}
          />
        </>
      )}
    </section>
  );
}
