import { useCallback, useEffect, useState } from "react";
import {
  ROLE_NAMES,
  ROLE_RIGHTS,
  ROLES,
  type Role,
  type Workspace,
  type WorkspacePerson,
} from "@buildmoot/shared";
import { api, messageOf, ROLE_CHANGED } from "./api.ts";
import { Action, Avatar, confirmed, Pill } from "./ui.tsx";

const article = (role: Role) =>
  role === "editor" || role === "admin" ? "an" : "a";

interface PeopleProps {
  workspace: Workspace;
  isInSession?: boolean;
}

/** Who is in a workspace. Admins can invite and remove people, and choose their roles. */
export function People({ workspace, isInSession = false }: PeopleProps) {
  const [people, setPeople] = useState<WorkspacePerson[]>([]);
  const [login, setLogin] = useState("");
  const [role, setRole] = useState<Role>("editor");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const [problem, setProblem] = useState("");
  const isAdmin = workspace.role === "admin";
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
        await api("POST", path, { login: login.trim(), role });
        setLogin("");
      },
      `${login.trim()} can now sign in with GitHub. Buildmoot does not send a message, so send them ${isInSession ? "this page's address" : "the address of a session"} yourself.`,
    );
  const change = async (
    { githubId, login, role }: WorkspacePerson,
    to: Role,
  ) => {
    const question = {
      title: `Make ${login} ${article(to)} ${ROLE_NAMES[to].toLowerCase()}?`,
      text:
        role === "admin"
          ? "They can then no longer manage people, agents, keys and limits."
          : "They can then manage people, agents, keys and limits, and remove other admins.",
      action: `Make ${ROLE_NAMES[to].toLowerCase()}`,
    };
    if ((to === "admin" || role === "admin") && !(await confirmed(question)))
      return;
    await act(
      () => api("PUT", `${path}/${githubId}`, { role: to }),
      `${login} is ${article(to)} ${ROLE_NAMES[to].toLowerCase()} now.`,
    );
    dispatchEvent(new Event(ROLE_CHANGED)); // it may be the person's own
  };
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
            {!p.hasJoined && <Pill tone="ask">Invited</Pill>}
            {isAdmin ? (
              <RoleChoice
                label={`Role of ${p.login}`}
                value={p.role}
                disabled={busy}
                onChange={(to) => void change(p, to)}
              />
            ) : (
              <Pill>{ROLE_NAMES[p.role]}</Pill>
            )}
            {isAdmin && (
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
      {isAdmin ? (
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
          <label className="short">
            Role
            <RoleChoice value={role} onChange={setRole} />
          </label>
          <button className="button plain" disabled={busy || !login.trim()}>
            Invite
          </button>
        </form>
      ) : (
        <p className="help">Only admins can invite people and change roles.</p>
      )}
      <dl className="properties">
        {ROLES.map((r) => (
          <div key={r}>
            <dt>{ROLE_NAMES[r]}</dt>
            <dd>{ROLE_RIGHTS[r]}</dd>
          </div>
        ))}
      </dl>
      <p role="status">{said}</p>
      {problem && <p role="alert">{problem}</p>}
    </div>
  );
}

interface RoleChoiceProps {
  label?: string;
  value: Role;
  disabled?: boolean;
  onChange: (role: Role) => void;
}
const RoleChoice = ({ label, value, disabled, onChange }: RoleChoiceProps) => (
  <select
    aria-label={label}
    value={value}
    disabled={disabled}
    onChange={(e) => onChange(e.target.value as Role)}
  >
    {ROLES.map((role) => (
      <option key={role} value={role}>
        {ROLE_NAMES[role]}
      </option>
    ))}
  </select>
);
