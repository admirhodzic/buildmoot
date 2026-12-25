import { useCallback, useEffect, useState } from "react";
import type { Workspace, WorkspacePerson } from "@buildmoot/shared";
import { api, messageOf } from "./api.ts";
import { Action, Avatar, confirmed, Pill } from "./ui.tsx";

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
  const remove = async ({ githubId, login }: WorkspacePerson) => {
    const question = {
      title: `Remove ${login} from ${workspace.name}?`,
      text: "They lose access to all of its sessions at once.",
      action: "Remove",
    };
    if (await confirmed(question))
      await act(
        () => api("DELETE", `${path}/${githubId}`),
        `${login} no longer has access.`,
      );
  };

  return (
    <div className="stack">
      <ul className="rows">
        {people.map((p) => (
          <li key={p.githubId}>
            <Avatar name={p.login} />
            <span className="name">{p.login}</span>
            {p.role === "owner" && <Pill>Owner</Pill>}
            {!p.hasJoined && <Pill tone="ask">Invited</Pill>}
            {isOwner && p.role !== "owner" && (
              <Action
                look="ghost"
                disabled={busy}
                aria-label={`Remove ${p.login}`}
                onClick={() => remove(p)}
              >
                Remove
              </Action>
            )}
          </li>
        ))}
      </ul>
      {isOwner ? (
        <form
          className="inline"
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
          <button className="button plain" disabled={busy || !login.trim()}>
            Invite
          </button>
        </form>
      ) : (
        <p className="help">Only an owner can invite people.</p>
      )}
      <p role="status">{said}</p>
      {problem && <p role="alert">{problem}</p>}
    </div>
  );
}
