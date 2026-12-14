-- One receipt per external submission (website lead, form submission). The receipt is claimed
-- before any record is written and finished last, so concurrent duplicates back off and a
-- retried partial intake resumes with the same deterministic record ids instead of replaying
-- an incomplete result.
CREATE TABLE IF NOT EXISTS intake_receipts (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  source_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'complete')),
  person_id TEXT,
  matched_by TEXT,
  result_json TEXT,
  claim_token TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, source, source_key)
);
