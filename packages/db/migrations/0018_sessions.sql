-- People can delete a whole session. Its log then goes with it, and in no other way.
ALTER TABLE event DROP CONSTRAINT event_session_id_fkey,
  ADD CONSTRAINT event_session_id_fkey FOREIGN KEY (session_id) REFERENCES session ON DELETE CASCADE;

CREATE OR REPLACE FUNCTION refuse_event_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT FROM session WHERE id = OLD.session_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'The event log is append-only';
END $$;

-- A short name, made from the first messages. Null while there is none, and then the text itself is shortened.
ALTER TABLE session ADD COLUMN name text;
