-- A run without a task drafts the session's plan and changes no code.
ALTER TABLE run ALTER COLUMN task_id DROP NOT NULL;
-- The version of a task that a person allowed to start. An edit needs a new approval.
ALTER TABLE task ADD COLUMN approved_version integer;
-- Whoever started a task before had approved it as it was then.
UPDATE task t SET approved_version = 1 + (
  SELECT count(*) FROM event e WHERE e.session_id = t.session_id AND e.type = 'task.changed'
    AND e.payload->>'taskId' = t.id::text
    AND e.seq < (SELECT max(request_seq) FROM run WHERE task_id = t.id AND retry_of IS NULL))
  WHERE EXISTS (SELECT FROM run WHERE task_id = t.id);
