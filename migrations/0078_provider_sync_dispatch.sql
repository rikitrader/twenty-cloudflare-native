-- Durable OAuth sync intent. Connection creation and its first intent commit together.
-- Kept separate from execution cursors so retries never overwrite provider checkpoints.
CREATE TABLE IF NOT EXISTS provider_sync_dispatch (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES integration_accounts(id) ON DELETE CASCADE,
  next_due_at TEXT NOT NULL,
  dispatch_id TEXT,
  lease_token TEXT,
  lease_until TEXT,
  last_queued_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, account_id)
);
CREATE INDEX IF NOT EXISTS idx_provider_sync_dispatch_due ON provider_sync_dispatch(next_due_at, lease_until);

-- Stable identity lets reconnect reuse records/cursors instead of duplicating imported data.
CREATE TABLE IF NOT EXISTS integration_provider_identities (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('google','microsoft')),
  provider_subject TEXT NOT NULL,
  connection_generation TEXT NOT NULL,
  provider_handle TEXT,
  account_id TEXT NOT NULL UNIQUE REFERENCES integration_accounts(id) ON DELETE CASCADE,
  PRIMARY KEY (workspace_id, provider, provider_subject)
);
