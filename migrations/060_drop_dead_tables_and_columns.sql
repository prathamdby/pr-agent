-- 060_drop_dead_tables_and_columns
-- Drop unwired duplicate universal quota tables, orphaned code_index tables (019),
-- superseded review_run_artifacts table (037), dead workflow_start_admits column (042),
-- and unused webhook_events.error_message column (001).

DROP TABLE IF EXISTS universal_quota_leases;
DROP TABLE IF EXISTS universal_quota_buckets;
DROP TABLE IF EXISTS code_index_chunks;
DROP TABLE IF EXISTS code_index_snapshots;
DROP TABLE IF EXISTS review_run_artifacts;

ALTER TABLE pr_review_approvals
  DROP COLUMN IF EXISTS workflow_start_admits;

ALTER TABLE webhook_events
  DROP COLUMN IF EXISTS error_message;
