-- migration: no-transaction
-- 056_missing_fk_and_query_indexes
-- Non-blocking concurrent indexes for unindexed foreign keys, hot query/retention paths,
-- composite tenant FK support, and idempotent finding ledger receipts.

CREATE INDEX CONCURRENTLY IF NOT EXISTS github_head_ci_sources_owner_repo_head_idx
  ON github_head_ci_sources (owner, repo, head_sha);

CREATE INDEX CONCURRENTLY IF NOT EXISTS operation_intents_publish_record_id_idx
  ON operation_intents (publish_record_id)
  WHERE publish_record_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS pr_review_approvals_webhook_event_id_idx
  ON pr_review_approvals (webhook_event_id)
  WHERE webhook_event_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS pr_review_approvals_updated_at_idx
  ON pr_review_approvals (updated_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS publish_records_resource_step_updated_idx
  ON publish_records (resource_key, step, updated_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS pr_head_ci_state_repair_pending_updated_idx
  ON pr_head_ci_state (projection_repair_pending, updated_at, owner, repo, head_sha);

CREATE INDEX CONCURRENTLY IF NOT EXISTS webhook_event_replays_accepted_at_idx
  ON webhook_event_replays (accepted_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS agent_work_items_resource_created_id_idx
  ON agent_work_items (resource_key, created_at DESC, id DESC)
  WHERE head_sha IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS agent_work_items_installation_id_id_uidx
  ON agent_work_items (installation_id, id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS ask_quota_reservations_active_actor_idx
  ON ask_quota_reservations (actor_scope_key)
  WHERE released_at IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS ask_quota_reservations_active_repo_idx
  ON ask_quota_reservations (repository_scope_key)
  WHERE released_at IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS ask_quota_reservations_active_inst_idx
  ON ask_quota_reservations (installation_scope_key)
  WHERE released_at IS NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS finding_ledger_receipts_idempotency_uidx
  ON finding_ledger_receipts (installation_id, repo_id, pr_number, finding_id, kind, receipt_sha);
