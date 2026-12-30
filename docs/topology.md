# Topology

Three processes run the app. GitHub calls the web process. The web process writes to Postgres and returns success only after that commit. The worker reads the queue, runs the model, and posts back to the pull request.

```mermaid
flowchart LR
  GitHub[GitHub webhook] --> Web[ROLE=web /webhooks]
  Web --> Events[webhook_events]
  Events --> Items[agent_work_items]
  Items --> Boss[pg-boss]
  Boss --> Worker[ROLE=worker]
  Worker --> BotCache[bot_identity_cache]
  Worker --> Lease[PR actor lease]
  Lease --> Executor[feature executor]
  Executor --> Pi[Pi runtime]
  Executor --> Ledger[FindingLedgerV2]
  Executor --> Vfs[WorkspaceVFS]
  Vfs --> GitGw[GitGateway]
  Executor --> Egress[EgressGateway]
  Egress --> Surface[PrSurface]
  Surface --> Broker[GitHubTokenBroker]
  Broker --> GitHub
```

## Process contracts

`ROLE=web` and `ROLE=worker` split secret exposure: web holds webhook HMAC verification and Postgres access, while worker holds provider keys and mints GitHub installation tokens through `GitHubTokenBroker`. With `STRICT_ROLE_SECRETS=true`, startup fails if the other role's secrets are present; `false` scrubs unused role secrets at boot.

Bot identity (`app_id`, numeric `bot_user_id`, `bot_login`) is persisted in `bot_identity_cache` so finding and receipt ownership checks require both `authorType == "Bot"` and exact numeric `authorUserId == botUserId`. `FindingLedgerV2` tracks durable finding status and lease-fenced resolution receipts (`fixed` and `dismissed`). Local checkouts run git subprocesses through `GitGateway` (governed by `GIT_SANDBOX_MODE`) and expose path-policy-checked file reads through `WorkspaceVFS`. Every outbound GitHub comment, PR title, CI summary, and telemetry payload passes through `EgressGateway` for sanitization and runtime secret redaction.

A duplicate delivery stores metadata and creates no second job. That metadata does not prove an attack, and it expires on its own.

Review, description, and verification each take a per-pull-request lease, so one run of that type is active. Ask does not take that lease; its publish record makes a repeat delivery harmless. A lease epoch fences a write, so a holder that lost the lease cannot publish for the new holder. A delivery for work that is already completed or failed stops there.

Deploy web and worker together. Keep the work rows, the leases, the operation intents, and the publish records; a rollback can restart a leftover chain. The inspection steps are in the [queue runbook](agent-work-ops.md#terminal-watchdog-deliveries).

## Review, close, and approval

A review runs reconnaissance, then four specialists in parallel: correctness, security, quality, and tests. Judgment and publication follow. A new review checks the App's grants for that repository before it reads a checkout. One writer closes the check run and the optional commit status; if two attempts finish together, the first verdict stands. Recovery of that verdict is in the [queue runbook](agent-work-ops.md#own-verdict-recovery).

Close and reopen take the same lock as review intake. After the app has accepted a close or a merge, it will not start another review, transfer the progress comment, or create a stale-head replacement. A newer reopen from GitHub allows admission again and does not start a review by itself. A timestamp tie stays closed. Merged does not reopen. The record outlives webhook and work retention.

`FEATURE_REVIEW=approval` decides trust when the pull request opens. The trust rules are in [features.md](features.md). An untrusted fork gets one awaiting row and one notice, consumed once by a matching workflow start, an authorized approving review, or `/review`. Close or merge withdraws it. A delayed notice reads the row again before it writes.

## Pushes, cancellation, and a moved head

A slash `/review`, `/describe`, or `/verify` that reaches insertion resolves the active row in one upsert and holds that row until intake commits. If cancellation or completion wins first, the new command can start. Otherwise you get the in-progress acknowledgement. `/verify` also has a separate early check that does not take this lock. These locks are not the review advisory lock and not the execution lease.

Leased work reads cancellation again at the start and immediately before each mutation, then checks that it still holds the lease. A visible cancellation blocks new output. A request in flight cannot be withdrawn; the cancellation notice and verdict cleanup still run.

If the head moves, the stale run is cancelled and one replacement is enqueued for the latest head. The replacement keeps the progress comment. A retry merges into the stored child payload; stored values win, and fields that exist only on the incoming payload are added. That holds across lease epochs. If the parent fails before the handoff, the pending replacement is cancelled even when a claim or a delivery races the abort. An unconfirmed cancellation is logged at error level. Inspect the parent marker, the replacement, and the lease before you treat the cancel as done.

## CI, verification, and shutdown

`check_run` and `status` are stored as separate facts, even when the display name matches. A projection joins them with the installation's access to each CI source. An unknown source retries a bounded number of times; a denied source is not polled. Verification's failure signal moves with the head revision in the same transaction as the enqueue.

Verification checks cancellation and that the bound head is still live before it completes an empty inventory, and again at the later publish gate. A stale empty run completes as degraded and does not clear a verification failure signal. When the inventory is fresh, verification refreshes a changed standing app review. An open copy of the same finding id at or above the check threshold is a blocker even when the oldest thread for it is resolved or below it. The inventory read and publication share the pull request's thread lock with the end of a full review, so a full review cannot publish first and then be overwritten. A bounded lock timeout skips that best-effort update and does not fail the run.

CI projection keeps the accepted delivery and event ids on the job, including when a later delivery is folded into a queued job. That write commits with intake; if it fails, intake rolls back. How to trace an absorbed delivery is in the [queue runbook](agent-work-ops.md#ci-projection-delivery-attribution).

On shutdown the worker stops taking jobs, waits for pg-boss to drain, waits for in-flight handlers, then gives the durable queues one more wait while analytics flushes. The pg-boss connection stays open through those waits, so a handler can still save its result or queue follow-up work. Then the pg-boss connection and the Postgres pool close. Work still running at the cutoff is recovered by a later worker. A lost-running pass is advisory; if the lock is busy, the row is left for the next pass. Only a committed mark may close that run's check. A committed `queue_delivery_lost` mark does not emit a "work completed" event.

The progress comment has one owner, separate from the actor lease. A replacement keeps that comment. A late tick from the previous run is skipped or rejected, even if that run's lease has not expired. A revisioned update of the progress comment or the summary takes one lock around the read, the claim, the GitHub write, and the saved result. CI projection and a direct comment edit do not take that lock.

File ownership is in [development.md](development.md). Settings are in [configuration.md](configuration.md).
