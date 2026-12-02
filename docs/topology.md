# Topology

Three processes run the app. GitHub calls the web process. The web process writes to Postgres and returns. The worker reads that queue, runs the model, and posts back to the pull request.

Lifecycle claims and watchdog hops do not spend work retries. A fresh piece of work does. Completing a run from saved receipts, with no new model work, is still allowed after the attempt cap.

```mermaid
flowchart LR
  GitHub[GitHub webhook] --> Web[ROLE=web /webhooks]
  Web --> Events[webhook_events]
  Events --> Items[agent_work_items]
  Items --> Boss[pg-boss]
  Boss --> Worker[ROLE=worker]
  Worker --> Lease[PR actor lease]
  Lease --> Executor[feature executor]
  Executor --> Pi[Pi runtime]
  Executor --> Surface[PrSurface]
  Surface --> GitHub
```

## What each process does

The web process checks the webhook signature, parses the event, and commits deduplication, the work item, and the pg-boss job in one transaction. It returns success only after that commit. A duplicate delivery stores metadata and does not create another job. The metadata is the incoming delivery id, a fingerprint of the body, and the reason it was rejected. Those rows do not prove that anyone is attacking you. They expire on their own arrival age.

The worker runs the queues. Review, description, triage, and verification each take a per-pull-request lease so one run of that type is active. Ask does not take that lease. Its safety is the publish record, so a repeat delivery does not post a second answer. Publication goes through `PrSurface`. The lease epoch fences a write, so a holder that lost the lease cannot publish for the new holder.

Only a queued or running leased job seeds recovery before it tries to acquire the lease. A delivery for work that is already completed or failed stops there. It does not acquire a lease, run the model, or publish. Upgrade the workers together. A rollback keeps the rows and can restart a leftover chain. Keep the work rows, the leases, the operation intents, and the publish records. The inspection steps are in the [queue runbook](agent-work-ops.md#terminal-watchdog-deliveries).

## Review, close, and approval

A review runs reconnaissance, then four specialists in parallel. They are correctness, security, quality, and tests. Judgment and publication follow. Correctness, security, quality, and tests stay four separate reviewers. A new review checks the App's grants for that repository before it reads a checkout. The check run and the optional commit status are closed by one writer. If two attempts finish together, the first verdict stands. Recovery of that verdict is in the [queue runbook](agent-work-ops.md#own-verdict-recovery).

Close and reopen take the same lock as review intake. After the app has accepted a close or a merge, it will not start another review, transfer the progress comment, or create a stale-head replacement. A slash command gets a reply that says so. A newer reopen from GitHub allows admission again and does not start a review by itself. A timestamp tie stays closed. Merged does not reopen. The record outlives webhook and work retention.

`FEATURE_REVIEW=approval` decides trust when the pull request opens. The trust rules are in [features.md](features.md). An untrusted fork gets one awaiting row and one notice. A matching pull request workflow start, an authorized approving review, or `/review` consumes that row once. Close or merge withdraws it. A delayed notice reads the row again before it writes. The queries are in [review approvals](agent-work-ops.md#review-approvals).

A review that can bind a base commit stores a validated, redacted artifact. That store is not a transcript and it is not evidence by itself. Receipts, audit rows, and a committed terminal state stay independent. The rollout is in [operations.md](operations.md#review-reliability-rollout).

## Pushes, cancellation, and a moved head

A slash `/review`, `/describe`, `/triage`, or `/verify` that reaches insertion resolves the active row in one upsert and holds that row until intake commits. If cancellation or completion wins first, the new command can start. Otherwise you get the in-progress acknowledgement. `/verify` also has a separate early check that does not take this lock. These locks are not the review advisory lock and they are not the execution lease.

Leased work reads cancellation again at the start and immediately before each mutation, then checks that it still holds the lease. A visible cancellation blocks new output. A request already in flight cannot be withdrawn. The cancellation notice and verdict cleanup still run.

If the pull request head moves, the stale run is cancelled and one replacement is enqueued for the latest head. The replacement keeps the progress comment. A retry merges into the stored child payload. Stored values win. Fields that exist only on the incoming payload are added. That holds across lease epochs. If the parent fails before the handoff, the pending replacement is cancelled even when a claim or a delivery races the abort. A replacement that was handed off stays. An unconfirmed cancellation is logged at error level. Inspect the parent marker, the replacement, and the lease before you treat the cancel as done. The [queue runbook](agent-work-ops.md) has the queries.

## CI, verification, and shutdown

`check_run` and `status` are stored as separate facts, even when the display name matches. Opening, synchronizing, or reopening a pull request asks for a CI projection when that head has no seeded row. A completed workflow or check suite asks for the same projection. Acknowledgement, progress ticks, and publish ask again after they write a comment, when a seed or a newer revision is needed. The projection joins those facts with the installation's access to each CI source. An unknown source retries a bounded number of times. A denied source is not polled. A restored grant needs a fresh complete listing. Verification's failure signal moves with the head revision in the same transaction as the enqueue.

Verification checks cancellation and that the bound head is still the live head before it completes an empty inventory, and again at the later publish gate. A stale empty run completes as degraded and does not clear a verification failure signal. When the inventory is fresh, verification refreshes a changed standing app review. An open copy of the same finding id at or above the check threshold is a blocker even when the oldest thread for that id is resolved or below it. The review check counts that copy. The inventory read and the publication share the pull request's thread lock with the end of a full review, so a full review cannot publish first and then be overwritten. A bounded lock timeout skips that best-effort review update and does not fail the run.

CI projection keeps the accepted delivery and event ids on the job, including when a later delivery is folded into a job that is already queued. That write commits with intake. If it fails, intake rolls back. Worker logs still name the original delivery. The rendered cell comes from the head row. How to trace an absorbed delivery is in the [queue runbook](agent-work-ops.md#ci-projection-delivery-attribution).

On shutdown the worker stops taking jobs, waits for pg-boss to drain, waits for in-flight handlers, then gives the five durable queues one more wait while analytics flushes. Then the Postgres pool ends. Work that is still running at the cutoff is recovered by a later worker. A lost-running pass is advisory. If the lock is busy, the row is left for the next pass. Only a committed mark may close that run's check. A dead queued row of any of the five durable types is handled on the same path. Ask does not take the lease lock. A committed `queue_delivery_lost` mark does not emit a "work completed" event.

The progress comment has one owner, separate from the actor lease. A replacement keeps that comment. A late tick from the previous run is skipped or rejected, even if that run's lease has not expired yet. A revisioned update of the progress comment or the summary takes one lock around the read, the claim, the GitHub write, and the saved result. CI projection and a direct comment edit do not take that lock.

File ownership for these paths is in [development.md](development.md). Settings are in [configuration.md](configuration.md).
