CREATE TABLE native_calendar_events_v2 (
  id TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  starts_at TEXT NOT NULL,
  ends_at TEXT,
  all_day INTEGER NOT NULL DEFAULT 0,
  location TEXT,
  participants_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'confirmed',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sync_revision INTEGER NOT NULL DEFAULT 1,
  sync_source TEXT NOT NULL DEFAULT 'crm' CHECK (sync_source IN ('crm', 'calendar', 'provider')),
  sync_error TEXT,
  PRIMARY KEY (workspace_id, id)
);

INSERT INTO native_calendar_events_v2 (
  id, workspace_id, title, description, starts_at, ends_at, all_day,
  location, participants_json, status, created_by, created_at, updated_at
)
SELECT id, workspace_id, title, description, starts_at, ends_at, all_day,
       location, participants_json, status, created_by, created_at, updated_at
FROM native_calendar_events;

DROP TABLE native_calendar_events;
ALTER TABLE native_calendar_events_v2 RENAME TO native_calendar_events;
CREATE INDEX idx_native_calendar_events_workspace
  ON native_calendar_events(workspace_id, starts_at);

CREATE TABLE calendar_sync_outbox (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('upsert', 'delete', 'reconcile')),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'queued', 'delivering', 'delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_calendar_sync_outbox_pending
  ON calendar_sync_outbox(status, next_attempt_at, created_at);
CREATE INDEX idx_calendar_sync_outbox_workspace
  ON calendar_sync_outbox(workspace_id, event_id, created_at DESC);

CREATE TABLE calendar_webhook_receipts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  received_at TEXT NOT NULL,
  processed_at TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('received', 'applied', 'ignored', 'rejected'))
);

CREATE INDEX idx_calendar_webhook_receipts_workspace
  ON calendar_webhook_receipts(workspace_id, received_at DESC);

CREATE TABLE calendar_reconciliation_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  crm_count INTEGER NOT NULL DEFAULT 0,
  calendar_count INTEGER NOT NULL DEFAULT 0,
  pushed_count INTEGER NOT NULL DEFAULT 0,
  pulled_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT
);
