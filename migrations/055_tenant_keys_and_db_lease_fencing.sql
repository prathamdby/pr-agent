-- 055_tenant_keys_and_db_lease_fencing

ALTER TABLE publish_records
  ADD COLUMN IF NOT EXISTS installation_id bigint,
  ADD COLUMN IF NOT EXISTS repo_id bigint;

ALTER TABLE pr_actor_leases
  ADD COLUMN IF NOT EXISTS installation_id bigint,
  ADD COLUMN IF NOT EXISTS repo_id bigint;

ALTER TABLE pr_head_ci_state
  ADD COLUMN IF NOT EXISTS installation_id bigint,
  ADD COLUMN IF NOT EXISTS repo_id bigint;

ALTER TABLE pr_review_approvals
  ADD COLUMN IF NOT EXISTS installation_id bigint,
  ADD COLUMN IF NOT EXISTS repo_id bigint;

ALTER TABLE verdict_projections
  ADD COLUMN IF NOT EXISTS installation_id bigint,
  ADD COLUMN IF NOT EXISTS repo_id bigint;

UPDATE publish_records AS pr
   SET installation_id = awi.installation_id
  FROM agent_work_items AS awi
 WHERE pr.work_item_id = awi.id
   AND pr.installation_id IS NULL;

UPDATE pr_actor_leases AS l
   SET installation_id = awi.installation_id
  FROM agent_work_items AS awi
 WHERE l.work_item_id = awi.id
   AND l.installation_id IS NULL;

UPDATE pr_head_ci_state AS s
   SET installation_id = awi.installation_id
  FROM (
    SELECT DISTINCT ON (owner, repo, head_sha)
           owner,
           repo,
           head_sha,
           installation_id
      FROM agent_work_items
     ORDER BY owner, repo, head_sha, created_at DESC, id DESC
  ) AS awi
 WHERE s.owner = awi.owner
   AND s.repo = awi.repo
   AND s.head_sha = awi.head_sha
   AND s.installation_id IS NULL;

UPDATE pr_review_approvals AS a
   SET installation_id = awi.installation_id
  FROM (
    SELECT DISTINCT ON (resource_key)
           resource_key,
           installation_id
      FROM agent_work_items
     ORDER BY resource_key, created_at DESC, id DESC
  ) AS awi
 WHERE a.resource_key = awi.resource_key
   AND a.installation_id IS NULL;

UPDATE verdict_projections AS vp
   SET installation_id = awi.installation_id
  FROM agent_work_items AS awi
 WHERE vp.work_item_id = awi.id
   AND vp.installation_id IS NULL;

CREATE TABLE IF NOT EXISTS bot_identity_cache (
  app_id text PRIMARY KEY,
  bot_user_id bigint NOT NULL,
  bot_login text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION assert_pr_actor_lease_held(
  p_work_item_id uuid,
  p_lease_epoch bigint
)
RETURNS void
LANGUAGE plpgsql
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

ALTER TABLE webhook_event_replays
  DROP CONSTRAINT IF EXISTS webhook_event_replays_webhook_event_id_fkey;

ALTER TABLE webhook_event_replays
  ALTER COLUMN webhook_event_id DROP NOT NULL;

ALTER TABLE webhook_event_replays
  ADD CONSTRAINT webhook_event_replays_webhook_event_id_fkey
  FOREIGN KEY (webhook_event_id) REFERENCES webhook_events(id) ON DELETE SET NULL;
