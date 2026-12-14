-- AI chat replies use the publication intent of migrations 0082 and 0083. Rows that predate this
-- migration, and rows written by an older Worker, keep a NULL state and are never sent by the cron.
ALTER TABLE ai_chat_executions ADD COLUMN publication_state TEXT CHECK (publication_state IN ('pending','published'));
ALTER TABLE ai_chat_executions ADD COLUMN publication_lease_until TEXT;
ALTER TABLE ai_chat_executions ADD COLUMN publication_generation INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_ai_chat_executions_publication_pending
  ON ai_chat_executions(publication_lease_until) WHERE publication_state = 'pending';
-- For the cron pass that ends replies whose job is gone.
CREATE INDEX IF NOT EXISTS idx_ai_chat_executions_open
  ON ai_chat_executions(updated_at) WHERE status IN ('queued','running');

-- When each workflow version could start runs: its status was ACTIVE and its workflow's was active.
-- A period is [active_from, active_to); active_to is NULL while it lasts. One version has a row per
-- activation. Triggers keep it, so every writer is covered, including an older Worker. They take the
-- time from updated_at, so a manual status change must set updated_at too.
CREATE TABLE IF NOT EXISTS native_workflow_activations (
  id INTEGER PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  workflow_id TEXT NOT NULL REFERENCES native_workflows(id) ON DELETE CASCADE,
  version_id TEXT NOT NULL REFERENCES native_workflow_versions(id) ON DELETE CASCADE,
  active_from TEXT NOT NULL,
  active_to TEXT
);
CREATE INDEX IF NOT EXISTS idx_workflow_activations_workspace ON native_workflow_activations(workspace_id, active_from);
CREATE INDEX IF NOT EXISTS idx_workflow_activations_workflow ON native_workflow_activations(workflow_id);
CREATE INDEX IF NOT EXISTS idx_workflow_activations_version ON native_workflow_activations(version_id);

-- Earlier history was not kept. A version that is active now was activated at published_at (its
-- updated_at if that is missing), but its workflow may have been paused and resumed since; the
-- workflow's updated_at is the latest moment that can have happened. The later of the two is the
-- earliest start the stored data proves. Renaming a workflow also moves its updated_at.
INSERT INTO native_workflow_activations (workspace_id, workflow_id, version_id, active_from)
  SELECT v.workspace_id, v.workflow_id, v.id, MAX(COALESCE(v.published_at, v.updated_at), w.updated_at)
  FROM native_workflow_versions v JOIN native_workflows w ON w.id = v.workflow_id AND w.workspace_id = v.workspace_id
  WHERE v.status = 'ACTIVE' AND w.status = 'active';

CREATE TRIGGER IF NOT EXISTS workflow_version_inserted_active
AFTER INSERT ON native_workflow_versions
WHEN NEW.status = 'ACTIVE' AND EXISTS (SELECT 1 FROM native_workflows w WHERE w.id = NEW.workflow_id AND w.status = 'active')
BEGIN
  INSERT INTO native_workflow_activations (workspace_id, workflow_id, version_id, active_from)
    VALUES (NEW.workspace_id, NEW.workflow_id, NEW.id, NEW.updated_at);
END;

CREATE TRIGGER IF NOT EXISTS workflow_version_activated
AFTER UPDATE OF status ON native_workflow_versions
WHEN NEW.status = 'ACTIVE' AND OLD.status <> 'ACTIVE' AND EXISTS (SELECT 1 FROM native_workflows w WHERE w.id = NEW.workflow_id AND w.status = 'active')
BEGIN
  INSERT INTO native_workflow_activations (workspace_id, workflow_id, version_id, active_from)
    VALUES (NEW.workspace_id, NEW.workflow_id, NEW.id, NEW.updated_at);
END;

CREATE TRIGGER IF NOT EXISTS workflow_version_deactivated
AFTER UPDATE OF status ON native_workflow_versions
WHEN OLD.status = 'ACTIVE' AND NEW.status <> 'ACTIVE'
BEGIN
  UPDATE native_workflow_activations SET active_to = NEW.updated_at
    WHERE version_id = NEW.id AND active_to IS NULL;
END;

CREATE TRIGGER IF NOT EXISTS workflow_activated
AFTER UPDATE OF status ON native_workflows
WHEN NEW.status = 'active' AND OLD.status <> 'active'
BEGIN
  INSERT INTO native_workflow_activations (workspace_id, workflow_id, version_id, active_from)
    SELECT v.workspace_id, v.workflow_id, v.id, NEW.updated_at
    FROM native_workflow_versions v WHERE v.workflow_id = NEW.id AND v.status = 'ACTIVE';
END;

CREATE TRIGGER IF NOT EXISTS workflow_deactivated
AFTER UPDATE OF status ON native_workflows
WHEN OLD.status = 'active' AND NEW.status <> 'active'
BEGIN
  UPDATE native_workflow_activations SET active_to = NEW.updated_at
    WHERE workflow_id = NEW.id AND active_to IS NULL;
END;
