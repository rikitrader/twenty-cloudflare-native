CREATE TABLE IF NOT EXISTS billing_provider_customers (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider = 'stripe'),
  customer_id TEXT,
  subscription_id TEXT,
  checkout_session_id TEXT,
  last_event_created INTEGER,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_provider_customer
  ON billing_provider_customers(provider, customer_id)
  WHERE customer_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_provider_subscription
  ON billing_provider_customers(provider, subscription_id)
  WHERE subscription_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS billing_provider_events (
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  event_created INTEGER NOT NULL,
  workspace_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('processing','processed','ignored','failed')),
  error TEXT,
  received_at TEXT NOT NULL,
  processed_at TEXT,
  PRIMARY KEY (provider, event_id)
);

CREATE INDEX IF NOT EXISTS idx_billing_provider_events_workspace
  ON billing_provider_events(workspace_id, received_at DESC);
