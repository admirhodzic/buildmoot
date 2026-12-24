-- One attempt by an agent to do a task. What happened during it is in the session's event log.
CREATE TABLE run (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES session,
  project_id uuid REFERENCES project ON DELETE SET NULL,
  task text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'stopped', 'failed')),
  stop_requested boolean NOT NULL DEFAULT false,
  retry_of uuid REFERENCES run,
  -- The number of the event that asked for this run.
  request_seq integer NOT NULL,
  runner_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);
CREATE UNIQUE INDEX one_active_run ON run (session_id) WHERE status IN ('queued', 'running');
CREATE INDEX ON run (created_at) WHERE status IN ('queued', 'running');
