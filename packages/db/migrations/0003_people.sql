CREATE TABLE person (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- GitHub's number for the account. A login can be renamed and then taken by someone else.
  github_id bigint NOT NULL UNIQUE,
  login text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workspace (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (name <> ''),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE member (
  workspace_id uuid NOT NULL REFERENCES workspace,
  person_id uuid NOT NULL REFERENCES person,
  role text NOT NULL CHECK (role IN ('owner', 'member')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, person_id)
);
CREATE INDEX ON member (person_id);

-- Becomes a membership when the person signs in.
CREATE TABLE invite (
  workspace_id uuid NOT NULL REFERENCES workspace,
  github_id bigint NOT NULL,
  login text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner', 'member')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, github_id)
);
CREATE INDEX ON invite (github_id);

-- Holds only a hash, so a leaked copy of the database cannot be used to sign in.
CREATE TABLE sign_in (
  token_hash bytea PRIMARY KEY,
  person_id uuid NOT NULL REFERENCES person,
  expires_at timestamptz NOT NULL
);

ALTER TABLE session ADD COLUMN workspace_id uuid NOT NULL REFERENCES workspace;
CREATE INDEX ON session (workspace_id, created_at);
