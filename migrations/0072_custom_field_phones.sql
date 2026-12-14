-- Allow the PHONES field type ('phones'): a CRM needs a real phone field on Person.
-- SQLite cannot alter a CHECK constraint, so the table is rebuilt with identical columns.
CREATE TABLE custom_fields_v3 (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  object_type TEXT NOT NULL,
  field_key TEXT NOT NULL,
  label TEXT NOT NULL,
  field_type TEXT NOT NULL CHECK (field_type IN (
    'text', 'number', 'boolean', 'date', 'date_time', 'select',
    'multi_select', 'currency', 'address', 'rich_text', 'actor', 'array',
    'relation', 'uuid', 'phones'
  )),
  options_json TEXT,
  settings_json TEXT,
  is_nullable INTEGER NOT NULL DEFAULT 1 CHECK (is_nullable IN (0, 1)),
  is_unique INTEGER NOT NULL DEFAULT 0 CHECK (is_unique IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, object_type, field_key)
);
INSERT INTO custom_fields_v3 (id,workspace_id,object_type,field_key,label,field_type,options_json,settings_json,is_nullable,is_unique,created_at)
  SELECT id,workspace_id,object_type,field_key,label,field_type,options_json,settings_json,is_nullable,is_unique,created_at FROM custom_fields;
DROP TABLE custom_fields;
ALTER TABLE custom_fields_v3 RENAME TO custom_fields;
CREATE INDEX IF NOT EXISTS idx_custom_fields_workspace_object
  ON custom_fields(workspace_id, object_type, created_at, id);
