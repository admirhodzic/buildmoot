-- The command that has to succeed before a task's work becomes part of a session's code. Empty for none.
ALTER TABLE project ADD COLUMN check_command text NOT NULL DEFAULT '';
-- Whether another agent looks at finished work before people do.
ALTER TABLE project ADD COLUMN auto_review boolean NOT NULL DEFAULT true;

-- A session's code after one more task joined it. Nothing here ever changes.
CREATE TABLE code_step (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES session,
  -- Whose work joined.
  run_id uuid NOT NULL UNIQUE REFERENCES run,
  previous uuid REFERENCES code_step,
  -- All of the session's code: the commit it started from, and a Git patch with everything since.
  commit_sha text NOT NULL,
  patch bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Before, the changes of a run included those of the runs before it, so each one is a step already.
INSERT INTO code_step (id, session_id, run_id, commit_sha, patch, created_at)
  SELECT r.id, r.session_id, r.id, r.commit_sha, c.patch, coalesce(r.finished_at, r.created_at)
  FROM run r JOIN run_changes c ON c.run_id = r.id
  WHERE r.status = 'done' AND r.combined AND r.commit_sha IS NOT NULL;
UPDATE code_step s SET previous = r.continues FROM run r
  WHERE r.id = s.run_id AND r.continues IN (SELECT id FROM code_step);
ALTER TABLE session_code ADD COLUMN step_id uuid REFERENCES code_step;
UPDATE session_code SET step_id = run_id;
ALTER TABLE session_code ALTER COLUMN step_id SET NOT NULL;
ALTER TABLE session_code DROP COLUMN run_id;

ALTER TABLE run
  -- The code that it started from. Its changes are the difference from that. Null for the starting commit.
  ADD COLUMN base_step uuid REFERENCES code_step,
  -- Earlier work on the same task, which this run starts with and improves.
  ADD COLUMN revises uuid REFERENCES run,
  -- What people want to be different about that work.
  ADD COLUMN feedback text,
  -- The work that this run only looks at. Such a run has no task of its own.
  ADD COLUMN reviews uuid REFERENCES run,
  DROP COLUMN continues;
DROP INDEX one_active_plan;
CREATE UNIQUE INDEX one_active_plan ON run (session_id)
  WHERE task_id IS NULL AND reviews IS NULL AND status IN ('queued', 'running');
CREATE UNIQUE INDEX one_active_review ON run (reviews) WHERE status IN ('queued', 'running');

-- For work that improved earlier work: only what is different from that, as a Git patch.
ALTER TABLE run_changes ADD COLUMN since bytea;

-- Work that a person approved, on its way into the session's code.
CREATE TABLE merge (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES session,
  run_id uuid NOT NULL REFERENCES run,
  approved_by uuid NOT NULL REFERENCES person,
  -- The number of the event that asked for it. This is also the order.
  request_seq integer NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'joined', 'conflict', 'checks', 'problem', 'withdrawn')),
  -- How many runners have begun. One that crashed does not end it.
  attempts integer NOT NULL DEFAULT 0,
  runner_id text,
  -- The files that did not fit together, and what the check command or Git said.
  files text[] NOT NULL DEFAULT '{}',
  output text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_active_merge ON merge (run_id) WHERE status IN ('queued', 'running');
-- One after another, so that each is checked together with all before it.
CREATE UNIQUE INDEX one_running_merge ON merge (session_id) WHERE status = 'running';

-- Something that a reviewing agent found.
CREATE TABLE finding (
  id uuid PRIMARY KEY,
  review_id uuid NOT NULL REFERENCES run,
  position integer NOT NULL,
  file text NOT NULL,
  line integer,
  text text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'sent', 'dismissed'))
);
CREATE INDEX ON finding (review_id);
