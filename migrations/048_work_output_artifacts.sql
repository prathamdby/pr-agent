-- Durable save-then-publish output artifacts for ask, description, verification, and review.
-- Stores validated, secret-redacted publication outputs bound to work item, head SHA,
-- input fingerprint, and lease epoch / attempt so transient pre-acceptance GitHub failures
-- resend without rerunning the model. Deleted after successful publication and cascaded
-- when the parent agent_work_items row is removed by retention.
CREATE TABLE IF NOT EXISTS work_output_artifacts (
  work_item_id uuid NOT NULL REFERENCES agent_work_items(id) ON DELETE CASCADE,
  artifact_kind text NOT NULL CHECK (artifact_kind IN (
    'ask_reply', 'description_payload', 'verification_payload', 'review_summary'
  )),
  head_sha text NOT NULL CHECK (octet_length(head_sha) BETWEEN 1 AND 128),
  input_fingerprint text NOT NULL CHECK (input_fingerprint ~ '^[0-9a-f]{64}$'),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  envelope text NOT NULL CHECK (jsonb_typeof(envelope::jsonb) = 'object'),
  encoded_bytes integer GENERATED ALWAYS AS (octet_length(envelope)) STORED,
  lease_epoch bigint,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (work_item_id, artifact_kind),
  CHECK (encoded_bytes <= 1048576)
);

CREATE INDEX IF NOT EXISTS work_output_artifacts_work_item_head_idx
  ON work_output_artifacts (work_item_id, head_sha);
