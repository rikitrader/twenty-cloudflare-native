-- Each retry of a failed run and each form resume is a new publication of the same run. The number
-- is raised in the write that requeues the run and checked when a job claims it, so 'queued' at
-- generation N means "generation N has not started". Older Workers ignore the column and leave 0.
ALTER TABLE native_workflow_runs ADD COLUMN publication_generation INTEGER NOT NULL DEFAULT 0;
