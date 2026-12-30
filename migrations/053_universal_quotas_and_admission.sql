-- 053_universal_quotas_and_admission
CREATE TABLE universal_quota_buckets (
  feature text NOT NULL CHECK (feature IN (
    'review', 'ask', 'description', 'verification', 'ci_projection', 'ack'
  )),
  scope text NOT NULL CHECK (scope IN ('actor', 'repository', 'installation')),
  scope_key text NOT NULL CHECK (octet_length(scope_key) BETWEEN 1 AND 256),
  token_balance double precision NOT NULL CHECK (token_balance >= 0),
  last_refill_at timestamptz NOT NULL DEFAULT now(),
  outstanding_count integer NOT NULL DEFAULT 0 CHECK (outstanding_count >= 0),
  provider_tokens_used bigint NOT NULL DEFAULT 0 CHECK (provider_tokens_used >= 0),
  provider_tokens_reserved bigint NOT NULL DEFAULT 0 CHECK (provider_tokens_reserved >= 0),
  provider_window_started_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (feature, scope, scope_key)
);

CREATE INDEX universal_quota_buckets_updated_at_idx
  ON universal_quota_buckets (updated_at);

CREATE TABLE universal_quota_leases (
  id uuid PRIMARY KEY,
  feature text NOT NULL CHECK (feature IN (
    'review', 'ask', 'description', 'verification', 'ci_projection', 'ack'
  )),
  actor_scope_key text CHECK (actor_scope_key IS NULL OR octet_length(actor_scope_key) BETWEEN 1 AND 256),
  repository_scope_key text NOT NULL CHECK (octet_length(repository_scope_key) BETWEEN 1 AND 256),
  installation_scope_key text NOT NULL CHECK (octet_length(installation_scope_key) BETWEEN 1 AND 256),
  work_item_id text CHECK (work_item_id IS NULL OR octet_length(work_item_id) BETWEEN 1 AND 128),
  cost integer NOT NULL DEFAULT 1 CHECK (cost > 0),
  reserved_provider_tokens bigint NOT NULL DEFAULT 0 CHECK (reserved_provider_tokens >= 0),
  released_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX universal_quota_leases_active_idx
  ON universal_quota_leases (released_at)
  WHERE released_at IS NULL;

CREATE INDEX universal_quota_leases_work_item_idx
  ON universal_quota_leases (work_item_id)
  WHERE work_item_id IS NOT NULL;

ALTER TABLE pr_review_approvals
  ALTER COLUMN workflow_start_admits SET DEFAULT false;

UPDATE pr_review_approvals
   SET workflow_start_admits = false,
       updated_at = now()
 WHERE workflow_start_admits = true;
