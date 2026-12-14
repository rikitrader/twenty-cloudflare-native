-- One execution receipt per approval: concurrent executes with different
-- idempotency keys must not both record a receipt for the same approval.
CREATE UNIQUE INDEX IF NOT EXISTS idx_corporate_receipts_approval
  ON corporate_action_receipts(approval_id)
  WHERE approval_id IS NOT NULL;
