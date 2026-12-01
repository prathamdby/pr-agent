-- 047_ci_state_checks_trigger_scope
-- Scope pr_head_ci_state_checks_source_qualified trigger to checks updates only
-- so updates to authored, pr_numbers, version, or projection_repair_pending skip jsonb_each(NEW.checks).
DROP TRIGGER IF EXISTS pr_head_ci_state_checks_source_qualified ON pr_head_ci_state;
CREATE TRIGGER pr_head_ci_state_checks_source_qualified
  BEFORE INSERT OR UPDATE OF checks ON pr_head_ci_state
  FOR EACH ROW EXECUTE FUNCTION pr_head_ci_state_checks_source_qualified();
