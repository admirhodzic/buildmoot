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
  /** The newest attempt to open the project in a sandbox. */
  checkout: Checkout | null;
}
