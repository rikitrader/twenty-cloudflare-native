CREATE TABLE IF NOT EXISTS workspace_subdomains (
  subdomain TEXT PRIMARY KEY COLLATE NOCASE,
  workspace_id TEXT NOT NULL UNIQUE REFERENCES workspaces(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
