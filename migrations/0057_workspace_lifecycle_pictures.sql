CREATE TABLE IF NOT EXISTS workspace_lifecycle (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  activation_status TEXT NOT NULL DEFAULT 'ACTIVE'
    CHECK (activation_status IN ('PENDING','ACTIVE','DEACTIVATED','DELETING')),
  activated_at TEXT,
  deletion_requested_at TEXT,
  logo_url TEXT,
  logo_object_key TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_member_pictures (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  identity_subject TEXT NOT NULL,
  avatar_url TEXT NOT NULL,
  avatar_object_key TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, identity_subject)
);

CREATE INDEX IF NOT EXISTS idx_workspace_lifecycle_status
  ON workspace_lifecycle(activation_status, deletion_requested_at);
