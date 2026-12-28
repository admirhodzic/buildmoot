import { useCallback, useEffect, useState } from "react";
import {
  hasRole,
  type Me,
  type SessionSummary,
  type Workspace,
} from "@buildmoot/shared";
import { api, ROLE_CHANGED } from "./api.ts";
import { Icon } from "./icons.tsx";
import {
  follow,
  go,
  sessionPath,
  settingsPath,
  useRoute,
  type Route,
} from "./navigation.ts";
import { Session } from "./Session.tsx";
import { Sessions } from "./Sessions.tsx";
import { Settings } from "./Settings.tsx";
import { useHealth } from "./Status.tsx";
import {
  Action,
  Avatar,
  Confirmation,
  nameOfSession,
  Menu,
  MenuContext,
  PageHeader,
} from "./ui.tsx";

/** Why the last attempt to sign in did not work. The backend adds it to the address. */
const PROBLEMS: Record<string, string> = {
  "not-invited":
    "This GitHub account has not been invited. Ask an admin of a workspace to invite you.",
  "not-set-up": "Sign-in is not set up on this server yet.",
  cancelled: "You cancelled the sign-in.",
  expired:
    "The sign-in took too long or was started in another browser. Please try again.",
  "other-account":
    "That was a different GitHub account from the one you are signed in with.",
  failed: "GitHub could not confirm who you are. Please try again.",
};

/** The backend sends people back here once GitHub has listed their repositories. */
const CHOOSING =
  new URLSearchParams(location.search).get("repositories") === "ready";

type Account = "loading" | "signed-out" | "unreachable" | Me;

async function loadAccount(): Promise<Account> {
  try {
    const r = await fetch("/api/me");
    if (r.status === 401) return "signed-out";
    return r.ok ? ((await r.json()) as Me) : "unreachable";
  } catch {
    return "unreachable";
  }
}

export function App() {
  const route = useRoute();
  const [account, setAccount] = useState<Account>("loading");
  const [problem, setProblem] = useState(
    () => PROBLEMS[new URLSearchParams(location.search).get("signin") ?? ""],
  );
  useEffect(() => {
    // Keeps the message from coming back on a reload.
    if (location.search) history.replaceState(null, "", location.pathname);
    if (CHOOSING) go(settingsPath("repositories"));
    void loadAccount().then(setAccount);
  }, []);

  /** Looks up again what this person may do, because an admin can change that at any time. */
  const refresh = useCallback(async () => {
    const now = await loadAccount();
    if (typeof now === "string" && now !== "signed-out") return; // it is only not responding
    setAccount((old) =>
      typeof old !== "object" || JSON.stringify(old) === JSON.stringify(now)
        ? old
        : now,
    );
  }, []);
  useEffect(() => {
    const look = () => void (document.hidden || refresh());
    const timer = setInterval(look, 10_000);
    addEventListener(ROLE_CHANGED, look);
    document.addEventListener("visibilitychange", look);
    return () => {
      clearInterval(timer);
      removeEventListener(ROLE_CHANGED, look);
      document.removeEventListener("visibilitychange", look);
    };
  }, [refresh]);

  if (typeof account === "object")
    return (
      <>
        <Shell
          onRole={refresh}
          me={account}
          route={route}
          problem={problem}
          onRead={() => setProblem(undefined)}
          onSignedOut={() => setAccount("signed-out")}
        />
        <Confirmation />
      </>
    );
  const session = route.page === "session" ? `?session=${route.id}` : "";
  return (
    <main className="welcome">
      <Brand />
      {problem && (
        <p role="alert" className="notice">
          {problem}
        </p>
      )}
      {account === "loading" && <p>Loading…</p>}
      {account === "unreachable" && (
        <>
          <h1>Buildmoot is not responding</h1>
          <Action onClick={() => location.reload()}>Try again</Action>
        </>
      )}
      {account === "signed-out" && (
        <>
          <h1>Build software together, with people and AI agents</h1>
          <p>
            Plan a feature, let several agents work on it at the same time, and
            review everything before it is merged.
          </p>
          <a className="button primary" href={`/auth/github${session}`}>
            Sign in with GitHub
          </a>
          <p className="help">You need an invitation to enter.</p>
        </>
      )}
    </main>
  );
}

const Brand = () => (
  <span className="brand">
    <img src="/icon.svg" alt="" width="24" height="24" />
    Buildmoot
  </span>
);

const CHOSEN = "buildmoot-workspace";

/** The sessions of a workspace, looked up again from time to time while the page is visible. */
function useSessions(workspaceId: string | undefined, page: string) {
  const [state, setState] = useState<{ of: string; list: SessionSummary[] }>();
  const load = useCallback(() => {
    if (!workspaceId || document.hidden) return;
    const path = `/api/workspaces/${workspaceId}/sessions`;
    api<SessionSummary[]>("GET", path).then(
      (list) => setState({ of: workspaceId, list }),
      () => {},
    );
  }, [workspaceId]);
  useEffect(load, [load, page]);
  useEffect(() => {
    const timer = setInterval(load, 10_000);
    document.addEventListener("visibilitychange", load);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, [load]);
  const sessions = state?.of === workspaceId ? state?.list : undefined;
  return { sessions, reload: load };
}

interface ShellProps {
  me: Me;
  route: Route;
  problem?: string;
  onRead: () => void;
  onSignedOut: () => void;
  /** Called when this person has another role now. */
  onRole: () => void;
}

/** The navigation, with a page beside it. */
function Shell(props: ShellProps) {
  const { me, route, problem, onRead, onSignedOut, onRole } = props;
  const [chosen, setChosen] = useState(() => localStorage.getItem(CHOSEN));
  const [isOpen, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const workspace =
    me.workspaces.find((w) => w.id === chosen) ?? me.workspaces[0];
  const choose = useCallback((id: string) => {
    localStorage.setItem(CHOSEN, id);
    setChosen(id);
  }, []);
  const canWork = workspace && hasRole(workspace.role, "editor");
  const page = route.page === "session" ? route.id : route.page;
  const { sessions, reload } = useSessions(workspace?.id, page);
  useEffect(() => setOpen(false), [route]);
  const signOut = async () => {
    const r = await fetch("/auth/sign-out", { method: "POST" }).catch(
      () => null,
    );
    if (r?.ok) onSignedOut();
    else setFailed(true);
  };
  const message = failed
    ? "Signing out did not work. Please try again."
    : problem;
  return (
    <div className="app">
      <nav
        className={isOpen ? "sidebar open" : "sidebar"}
        aria-label="Buildmoot"
        onKeyDown={(e) => e.key === "Escape" && setOpen(false)}
      >
        <a {...follow("/")} className="home" aria-label="Buildmoot, home">
          <Brand />
        </a>
        {me.workspaces.length > 1 && (
          <select
            aria-label="Workspace"
            value={workspace?.id}
            onChange={(e) => {
              choose(e.target.value);
              if (route.page === "session") go("/");
            }}
          >
            {me.workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        )}
        {workspace && (
          <>
            <a
              {...follow("/")}
              className="entry"
              aria-current={route.page === "home" ? "page" : undefined}
            >
              <Icon name={canWork ? "plus" : "chat"} />
              {canWork ? "New session" : "All sessions"}
            </a>
            <a
              {...follow(settingsPath("repositories"))}
              className="entry"
              aria-current={route.page === "settings" ? "page" : undefined}
            >
              <Icon name="gear" />
              Settings
            </a>
            <h2>Sessions</h2>
            <ul>
              {sessions?.slice(0, 30).map((s) => (
                <li key={s.id}>
                  <a
                    {...follow(sessionPath(s.id))}
                    className="entry"
                    title={nameOfSession(s.name)}
                    aria-current={
                      route.page === "session" && route.id === s.id
                        ? "page"
                        : undefined
                    }
                  >
                    <span className="name">{nameOfSession(s.name)}</span>
                    {s.waiting > 0 ? (
                      <span
                        className="count"
                        aria-label={`${s.waiting} to review`}
                        title={`${s.waiting} to review`}
                      >
                        {s.waiting}
                      </span>
                    ) : (
                      s.active > 0 && (
                        <span
                          className="dot"
                          role="img"
                          aria-label="Agents at work"
                          title="Agents at work"
                        />
                      )
                    )}
                  </a>
                </li>
              ))}
            </ul>
          </>
        )}
        <SystemProblem />
        <div className="account">
          <Avatar name={me.login} />
          <span className="name">{me.login}</span>
          <Menu label="Account">
            <button onClick={() => void signOut()}>Sign out</button>
          </Menu>
        </div>
      </nav>
      {isOpen && (
        <button
          className="shade"
          aria-label="Close the navigation"
          onClick={() => setOpen(false)}
        />
      )}
      <MenuContext value={() => setOpen(true)}>
        <div className="page">
          {message && (
            <div role="alert" className="toast">
              {message}
              <Action
                icon="close"
                look="ghost"
                aria-label="Close this message"
                onClick={() => {
                  setFailed(false);
                  onRead();
                }}
              />
            </div>
          )}
          <Page
            {...{ me, route, workspace, sessions, choose, reload, onRole }}
          />
        </div>
      </MenuContext>
    </div>
  );
}

interface PageProps {
  me: Me;
  route: Route;
  workspace?: Workspace;
  sessions?: SessionSummary[];
  choose: (workspaceId: string) => void;
  /** Looks the sessions up again. */
  reload: () => void;
  onRole: () => void;
}
function Page(props: PageProps) {
  const { me, route, workspace, sessions, choose, reload, onRole } = props;
  if (route.page === "session")
    return (
      <Session
        key={route.id}
        {...{ id: route.id, view: route.view, me }}
        onWorkspace={choose}
        onRenamed={reload}
        onRole={onRole}
      />
    );
  if (!workspace)
    return (
      <main className="content">
        <PageHeader>
          <h1>No workspace yet</h1>
        </PageHeader>
        <p>You are not in any workspace. Ask an admin to invite you.</p>
      </main>
    );
  if (route.page === "settings")
    return (
      <Settings
        key={workspace.id}
        {...{ workspace, part: route.part, choosing: CHOOSING }}
      />
    );
  return <Sessions key={workspace.id} {...{ workspace, sessions }} />;
}

/** Says so when a part of Buildmoot does not work. */
function SystemProblem() {
  const parts = Object.entries(useHealth()).filter(
    ([, state]) => state === "down",
  );
  if (!parts.length) return null;
  return (
    <p role="status" className="system-problem">
      <Icon name="alert" />
      {parts[0]![0]} is not responding
    </p>
  );
}
