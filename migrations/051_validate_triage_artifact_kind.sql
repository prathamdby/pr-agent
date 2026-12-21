-- Validate expanded work_output_artifacts artifact_kind check constraint without blocking concurrent writes
ALTER TABLE work_output_artifacts
  VALIDATE CONSTRAINT work_output_artifacts_artifact_kind_v2_check;
