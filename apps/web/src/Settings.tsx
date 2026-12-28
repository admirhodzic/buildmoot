import { hasRole, onlyFor, type Workspace } from "@buildmoot/shared";
import { useEffect } from "react";
import {
  follow,
  SETTINGS,
  settingsPath,
  type SettingsPart,
} from "./navigation.ts";
import { Agents } from "./Agents.tsx";
import { People } from "./People.tsx";
import { Projects } from "./Projects.tsx";
import { SpendingSettings } from "./Spending.tsx";
import { Status } from "./Status.tsx";
import { PageHeader } from "./ui.tsx";

const NAMES: Record<SettingsPart, string> = {
  repositories: "Repositories",
  agents: "Agents",
  models: "Models and spending",
  people: "People",
  system: "System",
};

interface SettingsProps {
  workspace: Workspace;
  part: SettingsPart;
  choosing: boolean;
}

/** Everything about a workspace that is not a session. Each part is a page of its own. */
export function Settings({ workspace, part, choosing }: SettingsProps) {
  useEffect(() => {
    document.title = `${NAMES[part]} · Settings · Buildmoot`;
    return () => void (document.title = "Buildmoot");
  }, [part]);
  const { role } = workspace;
  const needed = part === "repositories" ? "maintainer" : "admin";
  return (
    <main className="content">
      <PageHeader>
        <div>
          <h1>Settings</h1>
          <p className="help">
            {workspace.name}
            {part !== "system" &&
              !hasRole(role, needed) &&
              ` · ${onlyFor(needed, "change these")}`}
          </p>
        </div>
      </PageHeader>
      <nav className="tabs" aria-label="Settings">
        {SETTINGS.map((id) => (
          <a
            key={id}
            {...follow(settingsPath(id))}
            aria-current={id === part ? "page" : undefined}
          >
            {NAMES[id]}
          </a>
        ))}
      </nav>
      <section>
        <h2>{NAMES[part]}</h2>
        {part === "repositories" && (
          <>
            <p className="help">
              What agents can work on. Nothing reaches GitHub before a person
              opens a pull request.
            </p>
            <Projects workspace={workspace} choosing={choosing} />
          </>
        )}
        {part === "agents" && (
          <>
            <p className="help">
              Who people can give work to. Several can use the same model with
              different instructions, such as a careful and a cheap one.
            </p>
            <Agents workspace={workspace} />
          </>
        )}
        {part === "models" && (
          <>
            <p className="help">
              Agents use your own provider accounts. With keys of two providers,
              agents review each other’s work.
            </p>
            <SpendingSettings workspace={workspace} />
          </>
        )}
        {part === "people" && (
          <>
            <p className="help">
              Everyone here can open all sessions in {workspace.name}. The role
              says what else they can do.
            </p>
            <People workspace={workspace} />
          </>
        )}
        {part === "system" && <Status />}
      </section>
    </main>
  );
}
