-- A workspace's own key for a provider's API. Only its last characters are readable here: the key that
-- decrypts it is in the server's settings, so a leaked copy of the database is not enough to use it.
CREATE TABLE provider_key (
  workspace_id uuid NOT NULL REFERENCES workspace,
  provider text NOT NULL CHECK (provider IN ('anthropic')),
  encrypted bytea NOT NULL,
  hint text NOT NULL,
  added_by uuid NOT NULL REFERENCES person,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, provider)
);

-- Money is counted in millionths of a US dollar.
ALTER TABLE workspace ADD COLUMN run_limit_micros integer NOT NULL DEFAULT 5000000
  CHECK (run_limit_micros BETWEEN 10000 AND 1000000000);

-- The limit is copied when a run is requested. Changing the workspace's limit affects later runs only.
ALTER TABLE run
  ADD COLUMN limit_micros integer NOT NULL DEFAULT 5000000,
  ADD COLUMN cost_micros bigint NOT NULL DEFAULT 0,
  ADD COLUMN sandbox_seconds integer NOT NULL DEFAULT 0;
ALTER TABLE run ALTER COLUMN limit_micros DROP DEFAULT;
