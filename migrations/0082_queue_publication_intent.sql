-- Publication state is separate from execution state: 'pending' means the queue has not confirmed
-- this row's job yet. Rows that predate this migration, and rows written by an older Worker, stay
-- NULL and are never reconciled, so historical failures are not re-sent.
ALTER TABLE native_workflow_runs ADD COLUMN publication_state TEXT CHECK (publication_state IN ('pending','published'));
ALTER TABLE native_workflow_runs ADD COLUMN publication_lease_until TEXT;
ALTER TABLE webhook_deliveries ADD COLUMN publication_state TEXT CHECK (publication_state IN ('pending','published'));
ALTER TABLE webhook_deliveries ADD COLUMN publication_lease_until TEXT;

CREATE INDEX IF NOT EXISTS idx_workflow_runs_publication_pending
  ON native_workflow_runs(publication_lease_until) WHERE publication_state = 'pending';
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_publication_pending
  ON webhook_deliveries(publication_lease_until) WHERE publication_state = 'pending';
