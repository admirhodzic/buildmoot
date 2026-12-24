CREATE TABLE runner (
  id text PRIMARY KEY,
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
