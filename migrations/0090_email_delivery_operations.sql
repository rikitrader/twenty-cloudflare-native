-- Further operation IDs that were answered with a delivery another operation had started, so that a later
-- retry under any of them finds that delivery instead of sending a second copy. `repeated` is 1 when the delivery
-- had been sent before, so the retry is told again that nothing was sent for it.
-- Additive: the previous Worker version neither reads nor writes this table.
CREATE TABLE IF NOT EXISTS email_delivery_operations (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  actor_subject TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL REFERENCES email_deliveries(id) ON DELETE CASCADE,
  repeated INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, actor_subject, operation_id)
);
CREATE INDEX IF NOT EXISTS idx_email_delivery_operations_delivery ON email_delivery_operations(delivery_id);
