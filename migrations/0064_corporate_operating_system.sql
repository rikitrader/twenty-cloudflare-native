-- Corporate OS control plane. Business records continue to use the existing
-- metadata-driven custom object tables; these tables govern provisioning,
-- approvals, assistants, provider state, metrics, and durable execution.

CREATE TABLE IF NOT EXISTS corporate_os_installations (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  profile TEXT NOT NULL CHECK (profile IN ('corporate_hq','automation_lab','restricted_corporate','client_workspace')),
  manifest_version INTEGER NOT NULL,
  lab_only INTEGER NOT NULL DEFAULT 0 CHECK (lab_only IN (0,1)),
  external_actions_enabled INTEGER NOT NULL DEFAULT 0 CHECK (external_actions_enabled IN (0,1)),
  status TEXT NOT NULL CHECK (status IN ('provisioning','ready','degraded','disabled')),
  installed_by TEXT NOT NULL,
  installed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS corporate_os_modules (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  module_key TEXT NOT NULL,
  module_number INTEGER NOT NULL CHECK (module_number BETWEEN 1 AND 20),
  label TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('provisioned','disabled','degraded')),
  object_keys_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(object_keys_json)),
  installed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, module_key),
  UNIQUE (workspace_id, module_number)
);

CREATE TABLE IF NOT EXISTS corporate_provisioning_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  profile TEXT NOT NULL,
  manifest_version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','completed','failed')),
  dry_run INTEGER NOT NULL DEFAULT 0 CHECK (dry_run IN (0,1)),
  requested_by TEXT NOT NULL,
  summary_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(summary_json)),
  error_code TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_corporate_provisioning_workspace
  ON corporate_provisioning_runs(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS corporate_approval_requests (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  action_type TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','expired','cancelled','executing','executed','failed')),
  requester_subject TEXT NOT NULL,
  approver_subject TEXT,
  requested_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  decision_note TEXT,
  execution_receipt_id TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_corporate_approvals_queue
  ON corporate_approval_requests(workspace_id, status, expires_at, requested_at DESC);

CREATE TABLE IF NOT EXISTS corporate_action_receipts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  approval_id TEXT REFERENCES corporate_approval_requests(id) ON DELETE RESTRICT,
  action_type TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
  idempotency_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('accepted','authorized','authority_claimed','adapter_attempted','observed_effective','unknown','failed','cancelled')),
  actor_subject TEXT NOT NULL,
  provider_reference TEXT,
  error_code TEXT,
  error_message TEXT,
  accepted_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_corporate_receipts_state
  ON corporate_action_receipts(workspace_id, state, updated_at DESC);

CREATE TABLE IF NOT EXISTS corporate_agent_definitions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_key TEXT NOT NULL,
  name TEXT NOT NULL,
  purpose TEXT NOT NULL,
  scope_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(scope_json)),
  responsible_owner_subject TEXT,
  status TEXT NOT NULL CHECK (status IN ('draft','active','disabled')),
  daily_budget_units INTEGER NOT NULL CHECK (daily_budget_units BETWEEN 0 AND 1000000),
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms BETWEEN 1000 AND 120000),
  max_retries INTEGER NOT NULL CHECK (max_retries BETWEEN 0 AND 10),
  concurrency_limit INTEGER NOT NULL CHECK (concurrency_limit BETWEEN 1 AND 100),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, agent_key)
);

CREATE TABLE IF NOT EXISTS corporate_agent_versions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES corporate_agent_definitions(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  model TEXT NOT NULL,
  system_prompt TEXT NOT NULL,
  input_schema_json TEXT NOT NULL CHECK (json_valid(input_schema_json)),
  output_schema_json TEXT NOT NULL CHECK (json_valid(output_schema_json)),
  knowledge_policy_json TEXT NOT NULL CHECK (json_valid(knowledge_policy_json)),
  status TEXT NOT NULL CHECK (status IN ('draft','active','archived')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  activated_at TEXT,
  UNIQUE (agent_id, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_corporate_agent_active_version
  ON corporate_agent_versions(agent_id) WHERE status='active';

CREATE TABLE IF NOT EXISTS corporate_agent_tool_grants (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES corporate_agent_definitions(id) ON DELETE CASCADE,
  tool_key TEXT NOT NULL,
  permission TEXT NOT NULL CHECK (permission IN ('read','suggest','request_approval','execute')),
  object_keys_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(object_keys_json)),
  approval_required INTEGER NOT NULL DEFAULT 1 CHECK (approval_required IN (0,1)),
  external_action INTEGER NOT NULL DEFAULT 0 CHECK (external_action IN (0,1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, agent_id, tool_key)
);

CREATE TABLE IF NOT EXISTS corporate_agent_evaluations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES corporate_agent_definitions(id) ON DELETE CASCADE,
  case_key TEXT NOT NULL,
  input_json TEXT NOT NULL CHECK (json_valid(input_json)),
  expected_json TEXT NOT NULL CHECK (json_valid(expected_json)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','passed','failed')),
  last_run_at TEXT,
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  UNIQUE (agent_id, case_key)
);

CREATE TABLE IF NOT EXISTS corporate_agent_executions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES corporate_agent_definitions(id) ON DELETE CASCADE,
  agent_version_id TEXT NOT NULL REFERENCES corporate_agent_versions(id) ON DELETE RESTRICT,
  requested_by TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','waiting_approval','completed','failed','cancelled')),
  input_json TEXT NOT NULL CHECK (json_valid(input_json)),
  output_json TEXT CHECK (output_json IS NULL OR json_valid(output_json)),
  provenance_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(provenance_json)),
  usage_units INTEGER NOT NULL DEFAULT 0 CHECK (usage_units >= 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_corporate_agent_execution_status
  ON corporate_agent_executions(workspace_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS corporate_integration_adapters (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  adapter_key TEXT NOT NULL,
  category TEXT NOT NULL,
  provider TEXT,
  status TEXT NOT NULL CHECK (status IN ('not_connected','connected','degraded','error','disabled')),
  source_of_truth TEXT NOT NULL,
  sync_direction TEXT NOT NULL CHECK (sync_direction IN ('inbound','outbound','bidirectional','handoff_only')),
  auth_type TEXT NOT NULL,
  required_scopes_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(required_scopes_json)),
  mapping_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(mapping_json)),
  retry_policy_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(retry_policy_json)),
  webhook_verification TEXT,
  last_success_at TEXT,
  last_error_code TEXT,
  last_error_message TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, adapter_key)
);

CREATE TABLE IF NOT EXISTS corporate_metric_definitions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  metric_key TEXT NOT NULL,
  label TEXT NOT NULL,
  module_key TEXT NOT NULL,
  formula TEXT NOT NULL,
  source TEXT NOT NULL,
  reporting_period TEXT NOT NULL,
  currency_basis TEXT,
  stale_after_seconds INTEGER NOT NULL CHECK (stale_after_seconds > 0),
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, metric_key)
);

CREATE TRIGGER IF NOT EXISTS corporate_approval_payload_immutable
BEFORE UPDATE OF payload_json, payload_sha256, action_type, target_type, target_id, requester_subject
ON corporate_approval_requests
BEGIN
  SELECT RAISE(ABORT, 'approved action payload is immutable');
END;

CREATE TRIGGER IF NOT EXISTS corporate_receipt_terminal_immutable
BEFORE UPDATE OF state ON corporate_action_receipts
WHEN OLD.state IN ('observed_effective','failed','cancelled') AND NEW.state <> OLD.state
BEGIN
  SELECT RAISE(ABORT, 'terminal action receipt is immutable');
END;
