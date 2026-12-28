import type { Agent } from "./agents.ts";
import type { Role } from "./roles.ts";

export interface Workspace {
  id: string;
  name: string;
  role: Role;
}

/** Someone in a workspace, or invited to it. */
export interface WorkspacePerson {
  githubId: number;
  login: string;
  role: Role;
  /** False until an invited person signs in. */
  hasJoined: boolean;
}

/** What `GET /api/me` returns. */
export interface Me {
  id: string;
  githubId: number;
  login: string;
  workspaces: Workspace[];
}

/** What `GET /api/sessions/:id` returns. */
export interface SessionDetails extends Pick<
  SessionSummary,
  "id" | "createdAt"
> {
  /** Empty for a chat. */
  goal: string;
  workspace: Workspace;
  /** The names of everyone who is in the workspace or did something in the session, by their id. */
  people: Record<string, string>;
  /** The ids of those who are in the workspace now. */
  members: string[];
  /** Those of them whose role lets them own a run. */
  editors: string[];
  /** The agents of the workspace, oldest first. */
  agents: Agent[];
  /** The names of those that were removed, by their id. */
  formerAgents: Record<string, string>;
  /** The repository of the newest run, unless it was disconnected. */
  projectId: string | null;
  /** Whether its newest run had no repository, or people chose that when they began it. */
  withoutRepository: boolean;
}

export interface SessionSummary {
  id: string;
  /** The name that it was given, or else the beginning of its goal or of a chat. Empty for a chat in which nobody has written yet. */
  name: string;
  createdAt: string;
  /** When something last happened in it. */
  changedAt: string;
  /** How many tasks it has, how many are done, and how many wait for a person to approve their work. */
  tasks: number;
  done: number;
  waiting: number;
  /** How many agents are at work or wait for their turn. */
  active: number;
}
