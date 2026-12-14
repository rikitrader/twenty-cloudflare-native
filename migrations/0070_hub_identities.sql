-- Hub SSO links a CRM user to an immutable hub identity (project + hub user id), never by
-- mutable email: an email change can no longer redirect another person's hub sign-in.
-- native_user_id is UNIQUE so one CRM user can be bound to at most one hub identity.
CREATE TABLE IF NOT EXISTS hub_identities (
  project TEXT NOT NULL,
  hub_user_id TEXT NOT NULL,
  native_user_id TEXT NOT NULL UNIQUE REFERENCES native_users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project, hub_user_id)
);
