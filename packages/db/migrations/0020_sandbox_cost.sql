-- What the server's operator pays for a run's sandbox. Workspaces do not see it, and it does not count
-- towards their limits. Local Docker costs nothing.
ALTER TABLE run
  -- Millionths of a dollar for a second, as it was when the run started.
  ADD COLUMN sandbox_price integer NOT NULL DEFAULT 0;
ALTER TABLE run
  ADD COLUMN sandbox_cost_micros bigint NOT NULL GENERATED ALWAYS AS (sandbox_seconds::bigint * sandbox_price) STORED;
