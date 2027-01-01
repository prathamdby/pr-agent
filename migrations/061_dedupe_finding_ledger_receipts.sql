-- 061_dedupe_finding_ledger_receipts
-- Deduplicate pre-existing duplicate finding_ledger_receipts rows created before
-- receipt idempotency was enforced, keeping the earliest audit row per key.

DELETE FROM finding_ledger_receipts
 WHERE id IN (
   SELECT id
     FROM (
       SELECT id,
              row_number() OVER (
                PARTITION BY installation_id, repo_id, pr_number, finding_id, kind, receipt_sha
                ORDER BY created_at ASC, id ASC
              ) AS rn
         FROM finding_ledger_receipts
     ) ranked
    WHERE rn > 1
 );
