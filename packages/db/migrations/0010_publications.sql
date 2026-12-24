-- One attempt to put a run's changes on GitHub, approved by a person.
CREATE TABLE publication (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES session,
  run_id uuid NOT NULL REFERENCES run,
  title text NOT NULL,
  session_url text NOT NULL,
  approved_by uuid NOT NULL REFERENCES person,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  -- The number of the event that asked for it.
  request_seq integer NOT NULL,
  runner_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz
);
CREATE UNIQUE INDEX one_active_publication ON publication (session_id) WHERE status IN ('queued', 'running');
CREATE INDEX ON publication (created_at) WHERE status IN ('queued', 'running');
