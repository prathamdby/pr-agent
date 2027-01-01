-- migration: no-transaction
-- 062_finding_ledger_receipts_idempotency_index
-- Install the idempotency unique index concurrently after deduplicating legacy rows.

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS finding_ledger_receipts_idempotency_uidx
  ON finding_ledger_receipts (installation_id, repo_id, pr_number, finding_id, kind, receipt_sha);
