CREATE TABLE IF NOT EXISTS native_two_factor_methods (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES native_users(id) ON DELETE CASCADE,
  strategy TEXT NOT NULL DEFAULT 'TOTP' CHECK (strategy = 'TOTP'),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'VERIFIED')),
  encrypted_secret TEXT NOT NULL,
  secret_iv TEXT NOT NULL,
  last_used_counter INTEGER,
  pending_expires_at TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, strategy)
);
CREATE INDEX IF NOT EXISTS idx_native_two_factor_user ON native_two_factor_methods(user_id, status);

CREATE TABLE IF NOT EXISTS native_two_factor_login_challenges (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES native_users(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_native_two_factor_challenge_expiry ON native_two_factor_login_challenges(expires_at, consumed_at);

CREATE TABLE IF NOT EXISTS crm_message_lists (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(workspace_id, name)
);
CREATE INDEX IF NOT EXISTS idx_crm_message_lists_workspace ON crm_message_lists(workspace_id, position, created_at);

CREATE TABLE IF NOT EXISTS crm_message_list_members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  message_list_id TEXT NOT NULL REFERENCES crm_message_lists(id) ON DELETE CASCADE,
  record_type TEXT NOT NULL,
  record_id TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, message_list_id, record_type, record_id)
);
CREATE INDEX IF NOT EXISTS idx_crm_message_list_members_record ON crm_message_list_members(workspace_id, record_type, record_id);
