-- 057_tenant_keys_and_finding_ledger_expand
-- Metadata-only expand migration: adds immutable repo_id, approval head observation timestamp,
-- FindingLedgerV2 lease_work_type, capability app_id, and attaches composite tenant uniqueness
-- on agent_work_items using the concurrent index built in 056.

ALTER TABLE agent_work_items
  ADD COLUMN IF NOT EXISTS repo_id bigint;

ALTER TABLE pr_review_lifecycle
  ADD COLUMN IF NOT EXISTS installation_id bigint,
  ADD COLUMN IF NOT EXISTS repo_id bigint;

ALTER TABLE pr_review_approvals
  ADD COLUMN IF NOT EXISTS head_observed_at timestamptz;

ALTER TABLE finding_ledger_v2
  ADD COLUMN IF NOT EXISTS lease_work_type text;

ALTER TABLE github_repository_capabilities
  ADD COLUMN IF NOT EXISTS app_id text;

ALTER TABLE agent_work_items
  ADD CONSTRAINT agent_work_items_installation_id_id_key
  UNIQUE USING INDEX agent_work_items_installation_id_id_uidx;
