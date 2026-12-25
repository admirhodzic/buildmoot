-- A piece of the session's feature. Its history is in the event log. The session's row lock puts all
-- changes in order, also those of `waits_for`, which holds tasks of the same session.
CREATE TABLE task (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES session,
  position integer NOT NULL,
  -- Goes up with every edit, so that nobody overwrites a change they have not seen.
  version integer NOT NULL DEFAULT 1,
  title text NOT NULL CHECK (title <> ''),
  description text NOT NULL,
  checks text[] NOT NULL DEFAULT '{}',
  responsible_id uuid REFERENCES person,
  agent_id uuid REFERENCES agent,
  waits_for uuid[] NOT NULL DEFAULT '{}',
  files text[] NOT NULL DEFAULT '{}',
  changed_by uuid REFERENCES person,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON task (session_id, position);
ALTER TABLE run ADD COLUMN task_id uuid REFERENCES task;

-- Each earlier request becomes a task. A retry belongs to the task of the run that it repeats.
CREATE TEMP TABLE earlier ON COMMIT DROP AS
  WITH RECURSIVE attempt AS (
    SELECT id, id AS first FROM run WHERE retry_of IS NULL
    UNION ALL SELECT r.id, a.first FROM run r JOIN attempt a ON r.retry_of = a.id
  ), request AS (
    SELECT r.*, p.id AS person_id, btrim(r.task, E' \t\r\n') AS text,
      btrim(regexp_replace(regexp_replace(btrim(r.task, E' \t\r\n'),
        '^@' || r.agent_name || '(?![\w-])[,:]?', '', 'i'), '[[:space:][:cntrl:]]+', ' ', 'g')) AS line
    FROM run r LEFT JOIN event e ON e.session_id = r.session_id AND e.seq = r.request_seq AND e.actor_type = 'person'
      LEFT JOIN person p ON p.id::text = e.actor_id
    WHERE r.retry_of IS NULL
  )
  SELECT gen_random_uuid() AS id, session_id, person_id, agent_id,
    row_number() OVER (PARTITION BY session_id ORDER BY request_seq)::integer AS position,
    CASE WHEN line = '' THEN 'Task' WHEN length(line) > 120 THEN left(line, 119) || '…' ELSE line END AS title,
    CASE WHEN length(line) > 120 OR text LIKE E'%\n%' THEN text ELSE '' END AS description,
    (SELECT array_agg(a.id) FROM attempt a WHERE a.first = request.id) AS runs
  FROM request;
INSERT INTO task (id, session_id, position, title, description, responsible_id, agent_id, changed_by)
  SELECT id, session_id, position, title, description, person_id, agent_id, person_id FROM earlier;
UPDATE run SET task_id = earlier.id FROM earlier WHERE run.id = ANY (runs);
ALTER TABLE run ALTER COLUMN task_id SET NOT NULL;
CREATE INDEX ON run (task_id);

-- The old events cannot change, so new ones say which runs belong to which task.
INSERT INTO event (session_id, seq, actor_type, actor_id, type, payload)
  SELECT e.session_id, s.last_seq + e.position, 'system', 'buildmoot', 'task.created',
    jsonb_build_object('taskId', e.id, 'title', title, 'description', description, 'checks', '[]'::jsonb,
      'responsible', person_id, 'agentId', agent_id, 'waitsFor', '[]'::jsonb, 'files', '[]'::jsonb, 'runIds', runs)
  FROM earlier e JOIN session s ON s.id = e.session_id;
UPDATE session s SET last_seq = last_seq + (SELECT count(*) FROM earlier e WHERE e.session_id = s.id);
