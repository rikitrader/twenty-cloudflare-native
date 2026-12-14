ALTER TABLE migration_runs ADD COLUMN artifacts_cleaned_at TEXT;
CREATE INDEX IF NOT EXISTS idx_migration_runs_cleanup
  ON migration_runs(status, updated_at, artifacts_cleaned_at);

ALTER TABLE integration_message_folders ADD COLUMN is_synced INTEGER NOT NULL DEFAULT 1 CHECK (is_synced IN (0,1));
ALTER TABLE integration_message_folders ADD COLUMN pending_sync_action TEXT NOT NULL DEFAULT 'NONE';
ALTER TABLE integration_message_folders ADD COLUMN parent_folder_id TEXT;

CREATE TABLE IF NOT EXISTS integration_messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES integration_accounts(id) ON DELETE CASCADE,
  provider_message_id TEXT NOT NULL,
  provider_thread_id TEXT,
  folder_id TEXT,
  subject TEXT,
  sender_json TEXT NOT NULL DEFAULT '{}',
  recipients_json TEXT NOT NULL DEFAULT '[]',
  body_text TEXT,
  body_html TEXT,
  received_at TEXT,
  sent_at TEXT,
  is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0,1)),
  is_draft INTEGER NOT NULL DEFAULT 0 CHECK (is_draft IN (0,1)),
  deleted_at TEXT,
  provider_updated_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(workspace_id, account_id, provider_message_id)
);
CREATE INDEX IF NOT EXISTS idx_integration_messages_account
  ON integration_messages(workspace_id, account_id, received_at DESC, id);
