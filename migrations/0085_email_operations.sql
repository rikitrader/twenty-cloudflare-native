-- Lets a repeated compose-send find the delivery it already started instead of sending a second copy.
-- Both columns are nullable: notification mail and the previous Worker version leave them empty.
ALTER TABLE email_deliveries ADD COLUMN operation_id TEXT;
ALTER TABLE email_deliveries ADD COLUMN payload_fingerprint TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_deliveries_operation
  ON email_deliveries(workspace_id, actor_subject, operation_id) WHERE operation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_email_deliveries_fingerprint
  ON email_deliveries(workspace_id, actor_subject, payload_fingerprint, created_at) WHERE payload_fingerprint IS NOT NULL;
