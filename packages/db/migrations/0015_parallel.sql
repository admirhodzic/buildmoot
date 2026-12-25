-- Several tasks of a session can be worked on at the same time, but each one only once.
DROP INDEX one_active_run;
CREATE UNIQUE INDEX one_active_run ON run (task_id) WHERE status IN ('queued', 'running');
CREATE UNIQUE INDEX one_active_plan ON run (session_id) WHERE task_id IS NULL AND status IN ('queued', 'running');

-- The run that holds a session's newest code. New runs start from there.
CREATE TABLE session_code (
  session_id uuid REFERENCES session,
  project_id uuid REFERENCES project ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES run,
  PRIMARY KEY (session_id, project_id)
);
INSERT INTO session_code SELECT DISTINCT ON (r.session_id, r.project_id) r.session_id, r.project_id, r.id
  FROM run r JOIN run_changes ON run_id = r.id
  WHERE r.status = 'done' AND r.commit_sha IS NOT NULL AND r.project_id IS NOT NULL
  ORDER BY r.session_id, r.project_id, r.request_seq DESC;
-- Whether what a finished run did is part of that code. Before, one run always built on the last.
ALTER TABLE run ADD COLUMN combined boolean NOT NULL DEFAULT false;
UPDATE run SET combined = true WHERE status = 'done' AND task_id IS NOT NULL;

-- Someone wants this task to start as soon as the tasks that it waits for are done.
ALTER TABLE task ADD COLUMN start_requested_by uuid REFERENCES person;
ALTER TABLE task ADD COLUMN start_project_id uuid REFERENCES project ON DELETE SET NULL;
