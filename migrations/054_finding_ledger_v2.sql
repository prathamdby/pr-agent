-- Canonical FindingLedgerV2 tables for server-side finding ownership and server-minted resolution receipts.
CREATE TABLE finding_ledger_v2 (
  installation_id bigint NOT NULL CHECK (installation_id > 0),
  repo_id bigint NOT NULL CHECK (repo_id > 0),
  owner text NOT NULL CHECK (octet_length(owner) BETWEEN 1 AND 256),
  repo text NOT NULL CHECK (octet_length(repo) BETWEEN 1 AND 256),
  pr_number integer NOT NULL CHECK (pr_number > 0),
  finding_id text NOT NULL CHECK (octet_length(finding_id) BETWEEN 1 AND 128),
  fingerprint text NOT NULL CHECK (octet_length(fingerprint) BETWEEN 1 AND 256),
  status text NOT NULL DEFAULT 'open' CHECK (status IN (
    'open', 'fixed', 'dismissed', 'superseded'
  )),
  severity text NOT NULL CHECK (severity IN (
    'critical', 'high', 'medium', 'low', 'info'
  )),
  file text NOT NULL CHECK (octet_length(file) BETWEEN 1 AND 4096),
  line integer NOT NULL CHECK (line >= 0),
  end_line integer NOT NULL CHECK (end_line >= line),
  title text NOT NULL CHECK (octet_length(title) <= 2048),
  source text NOT NULL DEFAULT 'thread' CHECK (source IN ('thread', 'summary')),
  comment_id bigint CHECK (comment_id IS NULL OR comment_id > 0),
  thread_node_id text CHECK (
    thread_node_id IS NULL OR octet_length(thread_node_id) BETWEEN 1 AND 256
  ),
  bot_user_id bigint NOT NULL CHECK (bot_user_id >= 0),
  head_sha text NOT NULL CHECK (octet_length(head_sha) BETWEEN 1 AND 128),
  work_item_id text NOT NULL CHECK (octet_length(work_item_id) BETWEEN 1 AND 128),
  lease_epoch bigint NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (installation_id, repo_id, pr_number, finding_id)
);

CREATE TABLE finding_ledger_receipts (
  id bigserial PRIMARY KEY,
  installation_id bigint NOT NULL CHECK (installation_id > 0),
  repo_id bigint NOT NULL CHECK (repo_id > 0),
  pr_number integer NOT NULL CHECK (pr_number > 0),
  finding_id text NOT NULL CHECK (octet_length(finding_id) BETWEEN 1 AND 128),
  kind text NOT NULL CHECK (kind IN ('fixed', 'dismissed')),
  receipt_sha text NOT NULL CHECK (receipt_sha ~ '^[0-9a-f]{40,64}$'),
  actor_user_id bigint CHECK (actor_user_id IS NULL OR actor_user_id > 0),
  actor_login text NOT NULL CHECK (octet_length(actor_login) BETWEEN 1 AND 256),
  reason text CHECK (reason IS NULL OR octet_length(reason) <= 4000),
  work_item_id text NOT NULL CHECK (octet_length(work_item_id) BETWEEN 1 AND 128),
  lease_epoch bigint NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (installation_id, repo_id, pr_number, finding_id)
    REFERENCES finding_ledger_v2 (installation_id, repo_id, pr_number, finding_id)
    ON DELETE CASCADE
);

CREATE INDEX finding_ledger_v2_scope_status_idx
  ON finding_ledger_v2 (installation_id, repo_id, pr_number, status, updated_at DESC);

CREATE INDEX finding_ledger_v2_comment_idx
  ON finding_ledger_v2 (installation_id, repo_id, pr_number, comment_id)
  WHERE comment_id IS NOT NULL;

CREATE INDEX finding_ledger_receipts_finding_idx
  ON finding_ledger_receipts (installation_id, repo_id, pr_number, finding_id, created_at DESC);
