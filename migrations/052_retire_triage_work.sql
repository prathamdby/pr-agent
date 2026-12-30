-- 052_retire_triage_work
-- Retire active triage work items and release any PR actor leases they hold,
-- preserving historical rows and monotonic lease_epoch fencing.

UPDATE pr_actor_leases
   SET work_item_id = NULL,
       holder_id = NULL,
       expires_at = now()
 WHERE (
   work_type = 'triage'
   OR work_item_id IN (
     SELECT id
       FROM agent_work_items
      WHERE type = 'triage'
   )
 )
   AND (
     work_item_id IS NOT NULL
     OR holder_id IS NOT NULL
     OR expires_at > now()
   );

UPDATE agent_work_items
   SET status = 'cancelled',
       cancel_requested_at = COALESCE(cancel_requested_at, now()),
       completed_at = COALESCE(completed_at, now()),
       last_error = COALESCE(last_error, 'triage work type retired'),
       updated_at = now()
 WHERE type = 'triage'
   AND status IN ('queued', 'running');
