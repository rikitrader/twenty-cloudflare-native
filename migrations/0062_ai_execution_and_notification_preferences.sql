CREATE TABLE IF NOT EXISTS ai_chat_executions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES ai_chat_threads(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  actor_subject TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled')),
  model TEXT NOT NULL,
  input_characters INTEGER NOT NULL,
  output_characters INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  failure_code TEXT,
  failure_message TEXT,
  provenance_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(workspace_id,message_id)
);
CREATE INDEX IF NOT EXISTS idx_ai_chat_executions_workspace ON ai_chat_executions(workspace_id,status,created_at);

CREATE TABLE IF NOT EXISTS crm_notification_preferences (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  recipient_subject TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('in_app','email','operational')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,recipient_subject,channel)
);
