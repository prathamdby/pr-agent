-- Expand work_output_artifacts artifact_kind check constraint to allow triage_payload (NOT VALID for non-blocking deploy)
ALTER TABLE work_output_artifacts
  ADD CONSTRAINT work_output_artifacts_artifact_kind_v2_check
  CHECK (artifact_kind IN (
    'ask_reply',
    'description_payload',
    'verification_payload',
    'review_summary',
    'triage_payload'
  )) NOT VALID;

ALTER TABLE work_output_artifacts
  DROP CONSTRAINT IF EXISTS work_output_artifacts_artifact_kind_check;
