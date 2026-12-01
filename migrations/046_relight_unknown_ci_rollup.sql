-- 046_relight_unknown_ci_rollup
-- 045 left non-empty heads at rollup unknown so a listing could rebuild facts
-- the old name key had collapsed. A source row that already said the listing
-- was current skipped that refresh and the repair flag was then cleared.

UPDATE github_head_ci_sources AS source
   SET listing_required = true,
       updated_at = now()
  FROM pr_head_ci_state AS state
 WHERE source.owner = state.owner
   AND source.repo = state.repo
   AND source.head_sha = state.head_sha
   AND state.rollup = 'unknown'
   AND state.checks <> '{}'::jsonb
   AND source.access <> 'denied'
   AND source.listing_required = false;

UPDATE pr_head_ci_state
   SET projection_repair_pending = true
 WHERE rollup = 'unknown'
   AND checks <> '{}'::jsonb
   AND projection_repair_pending = false;
