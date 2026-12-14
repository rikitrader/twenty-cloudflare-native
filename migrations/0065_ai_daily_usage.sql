CREATE TABLE IF NOT EXISTS ai_daily_usage (
  workspace_id TEXT NOT NULL,
  usage_date TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0 CHECK (requests >= 0),
  input_characters INTEGER NOT NULL DEFAULT 0 CHECK (input_characters >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, usage_date),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ai_daily_usage_updated
  ON ai_daily_usage(updated_at);
