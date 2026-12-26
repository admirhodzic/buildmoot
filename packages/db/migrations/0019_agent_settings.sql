-- Owners add, change, pause and remove agents. Runs, tasks and events still name one that was removed.
ALTER TABLE agent
  -- Null for the workspace's own limit.
  ADD COLUMN limit_micros integer CHECK (limit_micros BETWEEN 1000 AND 1000000000),
  -- It can answer, plan and review. Nothing that it changes is saved.
  ADD COLUMN read_only boolean NOT NULL DEFAULT false,
  ADD COLUMN paused boolean NOT NULL DEFAULT false,
  ADD COLUMN removed_at timestamptz;
DROP INDEX agent_workspace_id_lower_idx;
CREATE UNIQUE INDEX ON agent (workspace_id, lower(name)) WHERE removed_at IS NULL;
ALTER TABLE run ADD COLUMN read_only boolean NOT NULL DEFAULT false;

-- What every agent that works on this repository gets.
ALTER TABLE project ADD COLUMN instructions text NOT NULL DEFAULT '';

-- Some models do a whole task for less than a cent.
ALTER TABLE workspace DROP CONSTRAINT workspace_run_limit_micros_check;
ALTER TABLE workspace ADD CHECK (run_limit_micros BETWEEN 1000 AND 1000000000);

-- An open-weight model at an address that an owner entered. Agents name it as the provider
-- 'open:<id>', and its key is in provider_key under the same name.
CREATE TABLE open_model (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace,
  name text NOT NULL,
  -- Where its API begins, such as https://openrouter.ai/api/v1
  url text NOT NULL,
  -- What that API calls the model.
  model text NOT NULL,
  -- The one company that OpenRouter should send requests to. Null elsewhere.
  host text,
  -- Millionths of a dollar for a million tokens.
  input_price integer NOT NULL CHECK (input_price BETWEEN 0 AND 1000000000),
  cached_price integer NOT NULL CHECK (cached_price BETWEEN 0 AND 1000000000),
  output_price integer NOT NULL CHECK (output_price BETWEEN 0 AND 1000000000),
  -- How many tokens it can read at once.
  context integer NOT NULL CHECK (context BETWEEN 16000 AND 10000000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON open_model (workspace_id);
