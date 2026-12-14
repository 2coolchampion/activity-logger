-- The existing job is the authority for dispatch, never a user-authored Edge.
-- Legacy jobs have no plan and cannot establish Phase 3 evidence.
ALTER TABLE source_jobs ADD COLUMN IF NOT EXISTS runtime_plan jsonb,
 ADD COLUMN IF NOT EXISTS runtime_nodes uuid[] NOT NULL DEFAULT '{}',
 ADD COLUMN IF NOT EXISTS runtime_hash text;
CREATE INDEX IF NOT EXISTS playbook_runs ON source_jobs
 (tenant_id, (runtime_plan->>'book'), created_at DESC) WHERE runtime_plan IS NOT NULL;
