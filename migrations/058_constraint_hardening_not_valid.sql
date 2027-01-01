-- 058_constraint_hardening_not_valid
-- Add missing table-level invariants as NOT VALID so concurrent writes are never blocked
-- while enforcing every invariant immediately for all new and updated rows.
-- Validated without blocking in 059_validate_constraints_and_harden_triggers.sql.

ALTER TABLE publish_records
  ADD CONSTRAINT publish_records_work_item_id_not_null_check
  CHECK (work_item_id IS NOT NULL) NOT VALID;

ALTER TABLE publish_records
  ADD CONSTRAINT publish_records_detail_object_check
  CHECK (jsonb_typeof(detail) = 'object') NOT VALID;

ALTER TABLE publish_records
  ADD CONSTRAINT publish_records_lease_epoch_nonneg_check
  CHECK (lease_epoch IS NULL OR lease_epoch >= 0) NOT VALID;

ALTER TABLE agent_work_items
  ADD CONSTRAINT agent_work_items_payload_object_check
  CHECK (jsonb_typeof(payload) = 'object') NOT VALID;

ALTER TABLE agent_work_items
  ADD CONSTRAINT agent_work_items_counters_nonneg_check
  CHECK (attempt_count >= 0 AND execution_epoch >= 0) NOT VALID;

ALTER TABLE agent_work_items
  ADD CONSTRAINT agent_work_items_review_lens_required_check
  CHECK (type <> 'review' OR review_lens IS NOT NULL) NOT VALID;

ALTER TABLE agent_work_items
  ADD CONSTRAINT agent_work_items_repo_id_positive_check
  CHECK (repo_id IS NULL OR repo_id > 0) NOT VALID;

ALTER TABLE operation_intents
  ADD CONSTRAINT operation_intents_detail_object_check
  CHECK (detail IS NULL OR jsonb_typeof(detail) = 'object') NOT VALID;

ALTER TABLE operation_intents
  ADD CONSTRAINT operation_intents_lease_epoch_nonneg_check
  CHECK (lease_epoch IS NULL OR lease_epoch >= 0) NOT VALID;

ALTER TABLE pr_actor_leases
  ADD CONSTRAINT pr_actor_leases_work_type_check
  CHECK (work_type IN ('review', 'description', 'verification', 'triage')) NOT VALID;

ALTER TABLE pr_actor_leases
  ADD CONSTRAINT pr_actor_leases_lease_epoch_nonneg_check
  CHECK (lease_epoch >= 0) NOT VALID;

ALTER TABLE pr_actor_leases
  ADD CONSTRAINT pr_actor_leases_holder_pair_check
  CHECK ((work_item_id IS NULL) = (holder_id IS NULL)) NOT VALID;

ALTER TABLE verdict_projections
  ADD CONSTRAINT verdict_projections_projected_at_check
  CHECK (verdict_status <> 'projected' OR projected_at IS NOT NULL) NOT VALID;

ALTER TABLE verdict_projections
  ADD CONSTRAINT verdict_projections_lease_epoch_nonneg_check
  CHECK (lease_epoch IS NULL OR lease_epoch >= 0) NOT VALID;

ALTER TABLE pr_review_approvals
  ADD CONSTRAINT pr_review_approvals_approved_state_requires_actor_check
  CHECK (state <> 'approved' OR approved_by IS NOT NULL) NOT VALID;

ALTER TABLE github_repository_capabilities
  ADD CONSTRAINT github_repository_capabilities_shape_check
  CHECK (jsonb_typeof(capabilities) = 'object' AND generation > 0) NOT VALID;

ALTER TABLE github_installation_rate_limit_circuits
  ADD CONSTRAINT github_installation_rate_limit_circuits_valid_check
  CHECK (installation_id > 0 AND last_error_kind IN ('primary', 'secondary')) NOT VALID;

ALTER TABLE bot_identity_cache
  ADD CONSTRAINT bot_identity_cache_valid_check
  CHECK (
    octet_length(app_id) BETWEEN 1 AND 128
    AND bot_user_id > 0
    AND octet_length(bot_login) BETWEEN 1 AND 256
  ) NOT VALID;

ALTER TABLE finding_ledger_v2
  ADD CONSTRAINT finding_ledger_v2_head_sha_hex_check
  CHECK (head_sha ~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$') NOT VALID;

ALTER TABLE finding_ledger_v2
  ADD CONSTRAINT finding_ledger_v2_lease_work_type_check
  CHECK (
    lease_work_type IS NULL
    OR lease_work_type IN ('review', 'verification', 'description')
  ) NOT VALID;

ALTER TABLE finding_ledger_receipts
  ADD CONSTRAINT finding_ledger_receipts_sha_hex_check
  CHECK (receipt_sha ~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$') NOT VALID;

ALTER TABLE finding_ledger_receipts
  ADD CONSTRAINT finding_ledger_receipts_finding_restrict_fkey
  FOREIGN KEY (installation_id, repo_id, pr_number, finding_id)
  REFERENCES finding_ledger_v2 (installation_id, repo_id, pr_number, finding_id)
  ON DELETE RESTRICT NOT VALID;

ALTER TABLE ask_quota_reservations
  ADD CONSTRAINT ask_quota_reservations_unknown_window_check
  CHECK (unknown_usage_charged = 0 OR unknown_usage_window_started_at IS NOT NULL) NOT VALID;
