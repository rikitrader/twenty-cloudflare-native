-- One receipt per REST import batch, so a retried batch is answered instead of written and counted again.
-- Additive: the previous Worker version neither reads nor writes this table.
CREATE TABLE IF NOT EXISTS import_batches (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  -- 'id:<batchId>' when the client names the batch, otherwise 'content:<payload fingerprint>'.
  batch_key TEXT NOT NULL,
  -- Replaced only while result_json is NULL: a batch that stopped may be corrected under its batchId.
  payload_fingerprint TEXT NOT NULL,
  -- Set only for a first batch sent without a runId: finds the run a retry belongs to.
  unnamed_key TEXT,
  -- NULL until the batch is counted. Written in the same transaction as the run's counters.
  -- Holds the counts, the refused rows and, with unnamed_key, the rows written and a hash of their content.
  result_json TEXT,
  -- Records counted in the run before this batch; names the batch's error artifact.
  base INTEGER,
  commit_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, run_id, batch_key)
);
CREATE INDEX IF NOT EXISTS idx_import_batches_unnamed
  ON import_batches(workspace_id, unnamed_key, created_at) WHERE unnamed_key IS NOT NULL;
