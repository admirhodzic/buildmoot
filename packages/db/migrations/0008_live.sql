-- One row for each open connection to a session. Who is present is not worth keeping after a crash.
CREATE UNLOGGED TABLE presence (
  connection_id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES session,
  person_id uuid NOT NULL REFERENCES person,
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON presence (session_id);

-- Tells every backend that a session has something new, once the change is saved. PostgreSQL sends
-- repeats from one transaction only once.
CREATE FUNCTION announce_session() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('session', coalesce(NEW.session_id, OLD.session_id)::text);
  RETURN NULL;
END $$;
CREATE TRIGGER event_is_announced AFTER INSERT ON event
  FOR EACH ROW EXECUTE FUNCTION announce_session();
CREATE TRIGGER presence_is_announced AFTER INSERT OR DELETE ON presence
  FOR EACH ROW EXECUTE FUNCTION announce_session();
