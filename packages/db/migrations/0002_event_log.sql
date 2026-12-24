CREATE TABLE session (
  id uuid PRIMARY KEY,
  goal text NOT NULL,
  -- The number of the newest event. Its row lock is what puts writers to one session in order.
  last_seq integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE event (
  session_id uuid NOT NULL REFERENCES session,
  seq integer NOT NULL CHECK (seq > 0),
  actor_type text NOT NULL CHECK (actor_type IN ('person', 'agent', 'system')),
  actor_id text NOT NULL,
  type text NOT NULL,
  payload jsonb NOT NULL,
  caused_by integer CHECK (caused_by < seq),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, seq),
  FOREIGN KEY (session_id, caused_by) REFERENCES event
);

CREATE FUNCTION refuse_event_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'The event log is append-only';
END $$;
CREATE TRIGGER event_is_append_only BEFORE UPDATE OR DELETE ON event
  FOR EACH ROW EXECUTE FUNCTION refuse_event_change();

-- Every command that took effect, so that a repeat returns the first result and does nothing else.
CREATE TABLE command (
  session_id uuid NOT NULL REFERENCES session,
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  request jsonb NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, key)
);
