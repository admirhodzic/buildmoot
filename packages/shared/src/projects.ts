export interface RepositoryChoice {
  githubId: number;
  fullName: string;
}

/** What `GET /api/repositories` returns. */
export interface RepositoryChoices {
  /** Where on GitHub to choose which repositories Buildmoot can reach. */
  installUrl: string | null;
  choices: RepositoryChoice[];
}

export interface Checkout {
  status: "queued" | "running" | "ready" | "failed";
  commit: string | null;
  output: string;
  problem: string | null;
}

export interface Project {
  id: string;
  fullName: string;
  defaultBranch: string;
  setupCommand: string;
  /** Has to succeed before a task's work becomes part of a session's code. Empty for none. */
  checkCommand: string;
  /** Whether another agent looks at finished work before people do. */
  autoReview: boolean;
  /** What every agent that works on it should know. */
  instructions: string;
  /** The newest attempt to open the project in a sandbox. */
  checkout: Checkout | null;
}

export type ProjectSettings = Pick<
  Project,
  "setupCommand" | "checkCommand" | "autoReview" | "instructions"
>;
