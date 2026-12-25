import { createContext, useContext } from "react";
import type { Agent, Me, Project, SessionDetails } from "@buildmoot/shared";
import type { Conversation, Run } from "./conversation.ts";
import type { SessionFile } from "./files.ts";
import type { View } from "./navigation.ts";
import type { TaskList } from "./tasks.ts";

/** What every part of a session's page can use. */
export interface SessionContext {
  details: SessionDetails;
  /** What people call the session, on one line. */
  name: string;
  me: Me;
  conversation: Conversation;
  list: TaskList;
  /** By their ids, also those that were removed. */
  files: Map<string, SessionFile>;
  /** The runs on a task, oldest first. */
  runsOf: (taskId: string) => Run[];
  /** The name of a person or an agent. */
  nameOf: (id: string | null | undefined) => string;
  projects: Project[];
  /**
   * The repository that new work is for. Null if it is only for files, and undefined while a person
   * still has to choose.
   */
  project: Project | null | undefined;
  setProject: (id: string | null) => void;
  /** Why this agent cannot work now, or null. */
  missingFor: (agent: Agent) => string | null;
  reloadProjects: () => void;
  /**
   * Sends a change to the session. `path` continues the session's own. Resolves to whether it worked,
   * and shows people why if it did not.
   */
  send: (path: string, body?: object, method?: string) => Promise<boolean>;
  /** Shows people why something did not work. */
  fail: (problem: string) => void;
  show: (view: View) => void;
  /** Begins a message to a run. */
  writeTo: (run: Run) => void;
}
const Context = createContext<SessionContext | null>(null);
export const SessionProvider = Context.Provider;
export const useSession = (): SessionContext => useContext(Context)!;
