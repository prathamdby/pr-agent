-- Durable verdict projection outbox for review and verification work items.
-- Committed atomically alongside work_output_artifacts under the live PR actor lease lock
-- so check runs, commit statuses, and review verdict events converge without rerunning models.
CREATE TABLE verdict_projections (
  work_item_id uuid NOT NULL REFERENCES agent_work_items(id) ON DELETE CASCADE,
  projection_kind text NOT NULL CHECK (projection_kind IN (
    'review_verdict', 'verification_verdict'
  )),
  resource_key text NOT NULL CHECK (octet_length(resource_key) BETWEEN 1 AND 512),
  review_lens text NOT NULL CHECK (octet_length(review_lens) BETWEEN 1 AND 64),
  head_sha text NOT NULL CHECK (octet_length(head_sha) BETWEEN 1 AND 128),
  verdict_status text NOT NULL DEFAULT 'pending' CHECK (verdict_status IN (
    'pending', 'projected', 'superseded', 'failed'
  )),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  lease_epoch bigint,
  publication_attempts integer NOT NULL DEFAULT 0 CHECK (publication_attempts >= 0),
  last_error text,
  projected_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (work_item_id, projection_kind)
);

CREATE INDEX verdict_projections_pending_idx
  ON verdict_projections (verdict_status, updated_at)
  WHERE verdict_status = 'pending';

CREATE INDEX verdict_projections_resource_head_idx
  ON verdict_projections (resource_key, head_sha, updated_at DESC);
