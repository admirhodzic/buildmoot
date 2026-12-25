-- Every workspace gets Codex beside Claude. It needs an OpenAI key before it can work.
INSERT INTO agent (workspace_id, name, kind, provider, created_at)
  SELECT id, 'Codex', 'codex', 'openai', clock_timestamp() FROM workspace
  ON CONFLICT DO NOTHING;
