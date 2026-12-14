CREATE TABLE IF NOT EXISTS integration_account_owners (
  account_id TEXT PRIMARY KEY REFERENCES integration_accounts(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  identity_subject TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_integration_account_owners_subject
  ON integration_account_owners(identity_subject, workspace_id);

CREATE TABLE IF NOT EXISTS r2_object_owners (
  object_key TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  identity_subject TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_r2_object_owners_subject
  ON r2_object_owners(identity_subject, workspace_id);
