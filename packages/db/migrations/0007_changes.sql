ALTER TABLE run
  -- The commit that the code started from.
  ADD COLUMN commit_sha text,
  -- An earlier run in the same session, whose changes this one builds on.
  ADD COLUMN continues uuid REFERENCES run;

-- What was different from the starting commit when a run ended, as a Git patch. It includes the changes
-- of the runs that this one continued.
CREATE TABLE run_changes (
  run_id uuid PRIMARY KEY REFERENCES run,
  patch bytea NOT NULL
);
