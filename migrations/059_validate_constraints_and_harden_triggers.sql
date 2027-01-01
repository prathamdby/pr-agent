-- 059_validate_constraints_and_harden_triggers
-- Validate constraints added in 058 using SHARE UPDATE EXCLUSIVE locks (no write blocking),
-- drop the superseded ON DELETE CASCADE receipt FK, lock ask quota bucket rollover atomically
-- inside release_ask_quota_reservation(), add BEFORE DELETE ask quota release, harden
-- assert_pr_actor_lease_held() search_path, and validate CI fact JSON object shape.

ALTER TABLE publish_records VALIDATE CONSTRAINT publish_records_work_item_id_not_null_check;
ALTER TABLE publish_records VALIDATE CONSTRAINT publish_records_detail_object_check;
ALTER TABLE publish_records VALIDATE CONSTRAINT publish_records_lease_epoch_nonneg_check;
ALTER TABLE agent_work_items VALIDATE CONSTRAINT agent_work_items_payload_object_check;
ALTER TABLE agent_work_items VALIDATE CONSTRAINT agent_work_items_counters_nonneg_check;
ALTER TABLE agent_work_items VALIDATE CONSTRAINT agent_work_items_review_lens_required_check;
ALTER TABLE agent_work_items VALIDATE CONSTRAINT agent_work_items_repo_id_positive_check;
ALTER TABLE operation_intents VALIDATE CONSTRAINT operation_intents_detail_object_check;
ALTER TABLE operation_intents VALIDATE CONSTRAINT operation_intents_lease_epoch_nonneg_check;
ALTER TABLE pr_actor_leases VALIDATE CONSTRAINT pr_actor_leases_work_type_check;
ALTER TABLE pr_actor_leases VALIDATE CONSTRAINT pr_actor_leases_lease_epoch_nonneg_check;
ALTER TABLE pr_actor_leases VALIDATE CONSTRAINT pr_actor_leases_holder_pair_check;
ALTER TABLE verdict_projections VALIDATE CONSTRAINT verdict_projections_projected_at_check;
ALTER TABLE verdict_projections VALIDATE CONSTRAINT verdict_projections_lease_epoch_nonneg_check;
ALTER TABLE pr_review_approvals VALIDATE CONSTRAINT pr_review_approvals_approved_state_requires_actor_check;
ALTER TABLE github_repository_capabilities VALIDATE CONSTRAINT github_repository_capabilities_shape_check;
ALTER TABLE github_installation_rate_limit_circuits VALIDATE CONSTRAINT github_installation_rate_limit_circuits_valid_check;
ALTER TABLE bot_identity_cache VALIDATE CONSTRAINT bot_identity_cache_valid_check;
ALTER TABLE finding_ledger_v2 VALIDATE CONSTRAINT finding_ledger_v2_head_sha_hex_check;
ALTER TABLE finding_ledger_v2 VALIDATE CONSTRAINT finding_ledger_v2_lease_work_type_check;
ALTER TABLE finding_ledger_receipts VALIDATE CONSTRAINT finding_ledger_receipts_sha_hex_check;
ALTER TABLE finding_ledger_receipts VALIDATE CONSTRAINT finding_ledger_receipts_finding_restrict_fkey;
ALTER TABLE ask_quota_reservations VALIDATE CONSTRAINT ask_quota_reservations_unknown_window_check;

DO $$
DECLARE
  cascade_fk text;
BEGIN
  FOR cascade_fk IN
    SELECT conname
      FROM pg_constraint
     WHERE conrelid = 'finding_ledger_receipts'::regclass
       AND contype = 'f'
       AND confdeltype = 'c'
       AND conname <> 'finding_ledger_receipts_finding_restrict_fkey'
  LOOP
    EXECUTE format('ALTER TABLE finding_ledger_receipts DROP CONSTRAINT %I', cascade_fk);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION release_ask_quota_reservation_for_work_item(p_work_item_id uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  reservation ask_quota_reservations%ROWTYPE;
  provider_charge bigint;
  charged_window timestamptz;
BEGIN
  SELECT *
    INTO reservation
    FROM ask_quota_reservations
   WHERE work_item_id = p_work_item_id
   FOR UPDATE;

  IF NOT FOUND OR reservation.released_at IS NOT NULL THEN
    RETURN;
  END IF;

  provider_charge := CASE
    WHEN reservation.provider_usage_known THEN 0
    ELSE reservation.reserved_provider_tokens
  END;

  -- Lock and update the installation bucket FIRST (aligned with admission order:
  -- installation -> repository -> actor) and read provider_window_started_at from
  -- the locked row atomically so concurrent window rollover cannot mischarge.
  UPDATE ask_quota_buckets
     SET outstanding_count = GREATEST(0, outstanding_count - 1),
         provider_tokens_reserved = GREATEST(
           0, provider_tokens_reserved - reservation.reserved_provider_tokens
         ),
         provider_tokens_used = provider_tokens_used + provider_charge,
         updated_at = clock_timestamp()
   WHERE scope = 'installation'
     AND scope_key = reservation.installation_scope_key
  RETURNING provider_window_started_at INTO charged_window;

  UPDATE ask_quota_reservations
     SET released_at = clock_timestamp(),
         reserved_provider_tokens = 0,
         unknown_usage_charged = CASE
           WHEN charged_window IS NOT NULL THEN provider_charge
           ELSE 0
         END,
         unknown_usage_window_started_at = CASE
           WHEN provider_charge > 0 AND charged_window IS NOT NULL THEN charged_window
           ELSE NULL
         END,
         updated_at = clock_timestamp()
   WHERE work_item_id = p_work_item_id;

  UPDATE ask_quota_buckets
     SET outstanding_count = GREATEST(0, outstanding_count - 1),
         updated_at = clock_timestamp()
   WHERE scope = 'repository'
     AND scope_key = reservation.repository_scope_key;

  UPDATE ask_quota_buckets
     SET outstanding_count = GREATEST(0, outstanding_count - 1),
         updated_at = clock_timestamp()
   WHERE scope = 'actor'
     AND scope_key = reservation.actor_scope_key;
END;
$$;

CREATE OR REPLACE FUNCTION release_ask_quota_reservation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.status IN ('queued', 'running')
     AND NEW.status IN ('superseded', 'cancelled', 'completed', 'failed') THEN
    PERFORM release_ask_quota_reservation_for_work_item(NEW.id);
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION release_ask_quota_reservation_on_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.status IN ('queued', 'running') THEN
    PERFORM release_ask_quota_reservation_for_work_item(OLD.id);
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS agent_work_items_release_ask_quota_on_delete ON agent_work_items;
CREATE TRIGGER agent_work_items_release_ask_quota_on_delete
  BEFORE DELETE ON agent_work_items
  FOR EACH ROW
  EXECUTE FUNCTION release_ask_quota_reservation_on_delete();

CREATE OR REPLACE FUNCTION assert_pr_actor_lease_held(
  p_work_item_id uuid,
  p_lease_epoch bigint
)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM 1
     FROM pr_actor_leases
    WHERE work_item_id = p_work_item_id
      AND lease_epoch = p_lease_epoch
      AND expires_at > now()
      FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'pr_actor_lease_lost'
      USING ERRCODE = 'P0001',
            DETAIL = format('work_item_id=%s lease_epoch=%s', p_work_item_id, p_lease_epoch);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION pr_head_ci_state_checks_source_qualified()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $function$
DECLARE
  fact record;
BEGIN
  IF jsonb_typeof(NEW.checks) <> 'object' THEN
    RAISE EXCEPTION 'pr_head_ci_state checks must be a JSON object';
  END IF;
  FOR fact IN SELECT key, value FROM jsonb_each(NEW.checks)
  LOOP
    IF jsonb_typeof(fact.value) <> 'object' THEN
      RAISE EXCEPTION 'pr_head_ci_state check fact must be a JSON object';
    END IF;
    IF (fact.value->>'source') NOT IN ('check_run', 'status')
       OR COALESCE(fact.value->>'name', '') = ''
       OR COALESCE(fact.value->>'status', '') = ''
       OR COALESCE(fact.value->>'observed_at', '') = '' THEN
      RAISE EXCEPTION 'pr_head_ci_state check fact missing required fields';
    END IF;
    IF fact.key IS DISTINCT FROM (fact.value->>'source') || E'\n' || (fact.value->>'name') THEN
      RAISE EXCEPTION 'pr_head_ci_state checks keys must be source-qualified';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$function$;
