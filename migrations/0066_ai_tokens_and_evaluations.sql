CREATE TABLE IF NOT EXISTS native_ai_tokens (
  token_hash TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  actor_subject TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('playground','transient')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_native_ai_tokens_expiry ON native_ai_tokens(workspace_id,purpose,expires_at);

CREATE TABLE IF NOT EXISTS native_agent_evaluation_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES native_automation_resources(id) ON DELETE CASCADE,
  requested_by TEXT NOT NULL,
  input TEXT NOT NULL,
  output TEXT NOT NULL,
  model TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_native_agent_evaluation_runs_agent ON native_agent_evaluation_runs(workspace_id,agent_id,created_at DESC);

CREATE TABLE IF NOT EXISTS native_agent_evaluation_scores (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL REFERENCES native_agent_evaluation_runs(id) ON DELETE CASCADE,
  score REAL NOT NULL CHECK (score >= 0 AND score <= 1),
  comment TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_native_agent_evaluation_scores_turn ON native_agent_evaluation_scores(workspace_id,turn_id,created_at);
