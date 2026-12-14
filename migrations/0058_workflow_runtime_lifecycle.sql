ALTER TABLE native_workflow_runs ADD COLUMN workflow_version_id TEXT;
ALTER TABLE native_workflow_runs ADD COLUMN definition_json TEXT;
ALTER TABLE native_workflow_runs ADD COLUMN started_at TEXT;
ALTER TABLE native_workflow_runs ADD COLUMN ended_at TEXT;
ALTER TABLE native_workflow_runs ADD COLUMN stop_requested_at TEXT;

ALTER TABLE native_workflow_run_steps RENAME TO native_workflow_run_steps_legacy;
CREATE TABLE native_workflow_run_steps (
  run_id TEXT NOT NULL REFERENCES native_workflow_runs(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('running','waiting','completed','failed','skipped','stopped')),
  output_json TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  attempt INTEGER NOT NULL DEFAULT 1,
  response_token TEXT,
  PRIMARY KEY (run_id, step_id)
);
INSERT INTO native_workflow_run_steps
  (run_id,step_id,workspace_id,status,output_json,error,started_at,completed_at)
SELECT run_id,step_id,workspace_id,status,output_json,error,started_at,completed_at
FROM native_workflow_run_steps_legacy;
DROP TABLE native_workflow_run_steps_legacy;
CREATE INDEX idx_native_workflow_run_steps_workspace
  ON native_workflow_run_steps(workspace_id, run_id, started_at);

CREATE INDEX IF NOT EXISTS idx_workflow_runs_version
  ON native_workflow_runs(workspace_id, workflow_version_id, created_at DESC);
