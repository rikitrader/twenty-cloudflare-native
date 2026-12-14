-- Related-record lookups (a person's opportunities, an opportunity's activities) had no
-- index on the linking column, so every record in a list scanned the whole workspace.
CREATE INDEX IF NOT EXISTS idx_opportunities_contact ON opportunities(workspace_id, point_of_contact_id, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_opportunities_company ON opportunities(workspace_id, company_id, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_activities_contact ON activities(workspace_id, contact_id, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_activities_company ON activities(workspace_id, company_id, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_activities_opportunity ON activities(workspace_id, opportunity_id, created_at DESC, id);
