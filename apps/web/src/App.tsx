import { useCallback, useEffect, useState } from "react";
import type { Me, Workspace } from "@buildmoot/shared";
import { useSessionId } from "./navigation.ts";
import { People } from "./People.tsx";
import { Projects } from "./Projects.tsx";
import { Session } from "./Session.tsx";
import { Sessions } from "./Sessions.tsx";
import { SpendingSettings } from "./Spending.tsx";
import { Status } from "./Status.tsx";

/** Why the last attempt to sign in did not work. The backend adds it to the address. */
const PROBLEMS: Record<string, string> = {
  "not-invited":
    "This GitHub account has not been invited. Ask the owner of a workspace to invite you.",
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
  const sessionId = useSessionId();
  const [account, setAccount] = useState<Account>("loading");
  const [problem] = useState(
    () => PROBLEMS[new URLSearchParams(location.search).get("signin") ?? ""],
  );

  useEffect(() => {
    // Keeps the message from coming back on a reload.
    if (location.search) history.replaceState(null, "", location.pathname);
    void loadAccount().then(setAccount);
  }, []);

  if (sessionId && typeof account === "object")
    return <Session key={sessionId} id={sessionId} me={account} />;
  return (
    <main>
      <h1>Buildmoot</h1>
      {problem && <p role="alert">{problem}</p>}
      {account === "loading" && <p>Loading…</p>}
      {account === "unreachable" && (
        <>
          <p role="alert">Buildmoot is not responding.</p>
          <button onClick={() => location.reload()}>Try again</button>
        </>
      )}
      {account === "signed-out" && (
        <>
          <p>
            A shared workspace for people and AI coding agents. You need an
            invitation to enter.
          </p>
          <a
            className="button"
            href={`/auth/github${sessionId ? `?session=${sessionId}` : ""}`}
          >
            Sign in with GitHub
          </a>
        </>
      )}
      {typeof account === "object" && (
        <Home me={account} onSignedOut={() => setAccount("signed-out")} />
      )}
      <Status />
    </main>
  );
}

function WorkspaceView({ workspace }: { workspace: Workspace }) {
  const [changes, setChanges] = useState(0); // tells the task form to look again
  const onChange = useCallback(() => setChanges((n) => n + 1), []);
  return (
    <section>
      <div className="row">
        <h2>{workspace.name}</h2>
        <span>{workspace.role === "owner" ? "Owner" : "Member"}</span>
      </div>
      <Projects workspace={workspace} choosing={CHOOSING} onChange={onChange} />
      <h3>People</h3>
      <People workspace={workspace} />
      <SpendingSettings workspace={workspace} onChange={onChange} />
      <Sessions workspace={workspace} changes={changes} />
    </section>
  );
}

function Home({ me, onSignedOut }: { me: Me; onSignedOut: () => void }) {
  const [failed, setFailed] = useState(false);
  const signOut = async () => {
    const r = await fetch("/auth/sign-out", { method: "POST" }).catch(
      () => null,
    );
    if (r?.ok) onSignedOut();
    else setFailed(true);
  };
  return (
    <>
      <div className="row">
        <p>Signed in as {me.login}</p>
        <button onClick={() => void signOut()}>Sign out</button>
      </div>
      {failed && (
        <p role="alert">Signing out did not work. Please try again.</p>
      )}
      <>
        {me.workspaces.length === 0 && (
          <p>You are not in any workspace. Ask an owner to invite you.</p>
        )}
        {me.workspaces.map((w) => (
          <WorkspaceView key={w.id} workspace={w} />
        ))}
      </>
    </>
  );
}
