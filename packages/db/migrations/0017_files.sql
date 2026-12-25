-- Something that people or agents put into a session. People can edit a text together, so its newest
-- state is here, as a Yjs document. `text` can be ahead of the newest version.
CREATE TABLE file (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES session,
  name text NOT NULL,
  is_text boolean NOT NULL,
  -- The number of the newest version.
  version integer NOT NULL DEFAULT 0,
  state bytea,
  -- The number of the newest update. Its row lock puts everyone who types in order.
  last_update integer NOT NULL DEFAULT 0,
  -- Who typed something since the newest version, the last one at the end.
  editors uuid[] NOT NULL DEFAULT '{}',
  removed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (is_text = (state IS NOT NULL))
);
CREATE UNIQUE INDEX one_file_by_name ON file (session_id, name) WHERE NOT removed;

-- Nothing here ever changes.
CREATE TABLE file_version (
  file_id uuid NOT NULL REFERENCES file,
  number integer NOT NULL,
  content bytea NOT NULL,
  -- The Yjs document of a text at that time, so that later work on this version fits newer ones.
  state bytea,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (file_id, number)
);

-- The latest things that people typed, for pages that are open. `state` has all of them.
CREATE TABLE file_update (
  file_id uuid NOT NULL REFERENCES file,
  number integer NOT NULL,
  data bytea NOT NULL,
  PRIMARY KEY (file_id, number)
);

CREATE TABLE file_comment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id uuid NOT NULL REFERENCES file,
  is_resolved boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A run without a project was one whose repository is disconnected. Now people can also want none.
ALTER TABLE run ADD COLUMN without_repository boolean NOT NULL DEFAULT false;
ALTER TABLE task ADD COLUMN start_without_repository boolean NOT NULL DEFAULT false;
ALTER TABLE session ADD COLUMN without_repository boolean NOT NULL DEFAULT false;
