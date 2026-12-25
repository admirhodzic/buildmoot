-- An agent that people in a workspace can give work to, by mentioning its name.
CREATE TABLE agent (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace,
  name text NOT NULL CHECK (name ~ '^[A-Za-z][A-Za-z0-9_-]{0,29}$'),
  -- The program that does the work, as the runner knows it.
  kind text NOT NULL,
  -- Whose model it uses, and so which of the workspace's keys.
  provider text NOT NULL,
  -- Null for the model that the server's operator chose for this kind.
  model text,
  -- What it should always keep in mind, on top of Buildmoot's own rules.
  instructions text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ON agent (workspace_id, lower(name));
INSERT INTO agent (workspace_id, name, kind, provider) SELECT id, 'Claude', 'claude', 'anthropic' FROM workspace;

-- Which providers there are is up to the code.
ALTER TABLE provider_key DROP CONSTRAINT provider_key_provider_check;

-- Copied when a run is requested, so that a changed agent affects later runs only.
ALTER TABLE run
  ADD COLUMN agent_id uuid REFERENCES agent,
  ADD COLUMN agent_name text,
  ADD COLUMN agent_kind text,
  ADD COLUMN provider text,
  ADD COLUMN model text,
  ADD COLUMN instructions text NOT NULL DEFAULT '';
UPDATE run SET agent_id = a.id, agent_name = a.name, agent_kind = a.kind, provider = a.provider
  FROM session s JOIN agent a USING (workspace_id) WHERE s.id = run.session_id;
ALTER TABLE run
  ALTER COLUMN agent_id SET NOT NULL,
  ALTER COLUMN agent_name SET NOT NULL,
  ALTER COLUMN agent_kind SET NOT NULL,
  ALTER COLUMN provider SET NOT NULL;
