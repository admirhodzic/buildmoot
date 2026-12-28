import { useState } from "react";
import { useSession } from "./context.ts";
import type { Publication, Run } from "./conversation.ts";
import { Icon } from "./icons.tsx";
import { isFinished } from "./tasks.ts";
import { Action, firstLine } from "./ui.tsx";

interface Props {
  /** Whose work joined last. */
  run: Run;
  /** The newest pull request with this code. */
  current?: Publication;
  /** How many tasks have joined since that. */
  added: number;
}

/** Where a person sends the session's code to GitHub, and what became of that. */
export function PullRequest({ run, current, added }: Props) {
  const { nameOf, list, name, send, canWork } = useSession();
  const { publication } = run;
  /** Work that is still going on, or that waits for a decision. */
  const missing = list.tasks.filter((task) => !isFinished(task)).length;
  const asCommits = added === 1 ? "as one commit" : "each as one commit";
  const [title, setTitle] = useState(publication?.title ?? name.slice(0, 72));
  const { url, number, problem } = publication ?? {};
  if (url)
    return (
      <div className="decision" data-tone="good">
        <p role="status">
          <a href={url} target="_blank" rel="noreferrer">
            Pull request #{number} <Icon name="link" />
          </a>{" "}
          has all of this code. Sent by {nameOf(publication!.by)}.
        </p>
      </div>
    );
  if (publication && !problem)
    return (
      <div className="decision" data-tone="busy">
        <p role="status">
          Sending the code to GitHub for {nameOf(publication.by)}…
        </p>
      </div>
    );
  if (!run.canPublish || !canWork) return null;
  return (
    <form
      className="decision"
      onSubmit={(e) => e.preventDefault()}
      data-tone={problem ? "bad" : ""}
    >
      {problem && <p role="alert">No pull request: {problem}</p>}
      <p>
        {current
          ? `Adds ${tasks(added)} to pull request #${current.number}, ${asCommits}.`
          : `Sends ${tasks(added)} to GitHub, ${asCommits}.`}
        {missing > 0 &&
          ` ${tasks(missing)} in this session ${missing === 1 ? "is" : "are"} not merged and will not be in it.`}
      </p>
      <label>
        {current ? "Title, if a new pull request is needed" : "Title"}
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={200}
          required
        />
      </label>
      <p className="help">
        {current &&
          `If #${current.number} is merged or closed, this opens a new one. `}
        Everyone who can read the repository will see the code, the tasks’
        titles, who approved them, who took part and a link to this session.
        Code that a later task removed stays visible in the commits.
      </p>
      <div className="buttons">
        <Action
          icon="branch"
          look="primary"
          disabled={!title.trim()}
          onClick={() => send(`runs/${run.runId}/pull-request`, { title })}
        >
          {current
            ? `Update pull request #${current.number}`
            : "Open pull request"}
        </Action>
      </div>
    </form>
  );
}

const tasks = (n: number) => (n === 1 ? "1 task" : `${n} tasks`);
