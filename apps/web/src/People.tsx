import { useCallback, useEffect, useState } from "react";
import type { Workspace, WorkspacePerson } from "@buildmoot/shared";
import { api, messageOf } from "./api.ts";

interface PeopleProps {
  workspace: Workspace;
  isInSession?: boolean;
}

/** Who is in a workspace. Owners can invite and remove people. */
export function People({ workspace, isInSession = false }: PeopleProps) {
  const [people, setPeople] = useState<WorkspacePerson[]>([]);
  const [login, setLogin] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const [problem, setProblem] = useState("");
  const isOwner = workspace.role === "owner";
  const path = `/api/workspaces/${workspace.id}/people`;
  const load = useCallback(
    () => api<WorkspacePerson[]>("GET", path).then(setPeople),
    [path],
  );
  useEffect(() => void load().catch(() => {}), [load]);

  const act = async (work: () => Promise<void>, done: string) => {
    setBusy(true);
    setProblem("");
    setSaid("");
    try {
      await work();
      await load();
      setSaid(done);
    } catch (error) {
      setProblem(messageOf(error));
    }
    setBusy(false);
  };
  const invite = () =>
    act(
      async () => {
        await api("POST", path, { login: login.trim() });
        setLogin("");
      },
      `${login.trim()} can now sign in with GitHub. Buildmoot does not send a message, so send them ${isInSession ? "this page's address" : "the address of a session"} yourself.`,
    );
  const remove = ({ githubId, login }: WorkspacePerson) => {
    if (confirm(`Remove ${login} from ${workspace.name}?`))
      void act(
        () => api("DELETE", `${path}/${githubId}`),
        `${login} no longer has access.`,
      );
  };

  return (
    <div>
      <ul>
        {people.map((p) => (
          <li key={p.githubId} className="row">
            <span>
              {p.login}
              {p.role === "owner" && " · Owner"}
              {!p.hasJoined && " · Invited, has not signed in yet"}
            </span>
            {isOwner && p.role !== "owner" && (
              <button
                disabled={busy}
                aria-label={`Remove ${p.login}`}
                onClick={() => remove(p)}
              >
                Remove
              </button>
            )}
          </li>
        ))}
      </ul>
      {isOwner ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void invite();
          }}
        >
          <label>
            Invite someone by GitHub username
            <input
              value={login}
              onChange={(e) => setLogin(e.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              required
            />
          </label>
          <button disabled={busy || !login.trim()}>Invite</button>
        </form>
      ) : (
        <p className="help">Only an owner can invite people.</p>
      )}
      <p className="help">
        Everyone here can open all sessions in {workspace.name}, give Claude
        work and stop it.
      </p>
      <p role="status">{said}</p>
      {problem && <p role="alert">{problem}</p>}
    </div>
  );
}
