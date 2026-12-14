-- One owner per website/form identity inside a workspace, so simultaneous submissions for the same
-- person agree on one contact id before either creates it. Contacts themselves stay free to share an
-- email. identity_key is a one-way digest, so no email or phone outlives the contact here.
CREATE TABLE IF NOT EXISTS intake_identities (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  identity_key TEXT NOT NULL,
  person_id TEXT NOT NULL,
  person_created INTEGER NOT NULL DEFAULT 0 CHECK (person_created IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, identity_key)
);
