-- Project hub SSO: a CRM native session created from a hub session stays linked to it so
-- hub logout / revocation ends the CRM session too. Login codes are the short-lived
-- /verify?loginToken= handoff so the long-lived session id never appears in a URL.
CREATE TABLE IF NOT EXISTS hub_session_links (
  native_session_id TEXT PRIMARY KEY REFERENCES native_sessions(id) ON DELETE CASCADE,
  hub_session_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hub_session_links_hub ON hub_session_links(hub_session_id);

CREATE TABLE IF NOT EXISTS hub_login_codes (
  code_hash TEXT PRIMARY KEY,
  native_session_id TEXT NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
