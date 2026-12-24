export type Role = "owner" | "member";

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
export interface SessionDetails extends SessionSummary {
  workspace: Workspace;
  /** The names of everyone who is in the workspace or did something in the session, by their id. */
  people: Record<string, string>;
  /** The repository of the newest run, unless it was disconnected. */
  projectId: string | null;
}

export interface SessionSummary {
  id: string;
  goal: string;
  createdAt: string;
}
