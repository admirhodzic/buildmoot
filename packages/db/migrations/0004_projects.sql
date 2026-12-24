-- Repositories a person was shown to have write access to on GitHub, kept briefly while they choose.
CREATE TABLE repository_choice (
  person_id uuid NOT NULL REFERENCES person,
  github_id bigint NOT NULL,
  installation_id bigint NOT NULL,
  full_name text NOT NULL,
  default_branch text NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (person_id, github_id)
);

-- A repository connected to a workspace.
CREATE TABLE project (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace,
  github_id bigint NOT NULL,
  installation_id bigint NOT NULL,
  full_name text NOT NULL,
  default_branch text NOT NULL,
  setup_command text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, github_id)
);

-- One attempt to open a project in a sandbox and run its setup command.
CREATE TABLE checkout (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES project ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'ready', 'failed')),
  runner_id text,
  commit_sha text,
  output text NOT NULL DEFAULT '',
  problem text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);
CREATE INDEX ON checkout (project_id, created_at);
CREATE UNIQUE INDEX one_active_checkout ON checkout (project_id) WHERE status IN ('queued', 'running');
