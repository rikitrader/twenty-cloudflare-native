-- Records who uploaded a file, so a file that is not linked to any record yet can only be linked by
-- that person (or an owner/admin). Both columns are nullable: files stored before this migration,
-- or by the previous Worker version, keep NULL.
ALTER TABLE crm_files ADD COLUMN uploaded_by TEXT;
ALTER TABLE pending_file_uploads ADD COLUMN uploaded_by TEXT;
