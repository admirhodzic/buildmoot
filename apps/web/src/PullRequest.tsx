import { useRef, useState, type FormEvent } from "react";
import { api, messageOf } from "./api.ts";
import type { Publication, Run } from "./conversation.ts";

interface PullRequestProps {
  sessionId: string;
  run: Run;
  /** Names by id. */
  people: Record<string, string>;
  /** The newest pull request of the session, if there is one. */
  current?: Publication;
}

/** Where a person approves the changes shown above, and what became of that. */
export function PullRequest(props: PullRequestProps) {
  const { run, people } = props;
  const { publication } = run;
  if (!publication) return run.canPublish ? <Approve {...props} /> : null;
  const by = `approved by ${people[publication.by] ?? "someone"}`;
  const { url, number, isNew, problem } = publication;
  if (url)
    return (
      <p role="status">
        <a href={url} target="_blank" rel="noreferrer">
          Pull request #{number}
        </a>{" "}
        {isNew ? "opened" : "has these changes"}, {by}.
      </p>
    );
  if (!problem)
    return <p role="status">Sending the changes to GitHub, {by}…</p>;
  return (
    <>
      <p role="alert">No pull request: {problem}</p>
      {run.canPublish && <Approve {...props} />}
    </>
  );
}

function titleFor(task: string): string {
  const text = task.replace(/@claude\b[,:]?/gi, "").trim();
  const line = text.split("\n")[0]!.trim().slice(0, 72);
  return line.charAt(0).toUpperCase() + line.slice(1);
}

function Approve({ sessionId, run, current }: PullRequestProps) {
  const [title, setTitle] = useState(
    run.publication?.title ?? titleFor(run.task),
  );
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  // Kept until it works, so that sending the same thing again has no second effect.
  const attempt = useRef({ title: "", key: "" });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (attempt.current.title !== title)
      attempt.current = { title, key: crypto.randomUUID() };
    setBusy(true);
    setProblem("");
    try {
      const path = `/api/sessions/${sessionId}/runs/${run.runId}/pull-request`;
      await api("POST", path, attempt.current);
      attempt.current = { title: "", key: "" };
    } catch (error) {
      setProblem(messageOf(error));
    }
    setBusy(false);
  };
  return (
    <form className="stack publish" onSubmit={submit}>
      <label>
        {current ? "What these changes do" : "Title of the pull request"}
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={200}
          required
          pattern=".*\S.*"
        />
      </label>
      <p className="help">
        {current &&
          `Adds the changes to pull request #${current.number}, or opens a new one if that is merged or closed. `}
        Review the changes first. Everyone who can read the repository will see
        them, this title, a link to this session, who took part and that you
        approved it.
      </p>
      <div className="buttons">
        <button disabled={busy || !title.trim()}>
          {current ? "Approve and send" : "Approve and open pull request"}
        </button>
      </div>
      {problem && <p role="alert">{problem}</p>}
    </form>
  );
}
