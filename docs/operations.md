# Operations

This page is what the running app does on a pull request, and the deploy details that are not the install steps.

Install from [README.md](../README.md). Set a switch in [features.md](features.md). Change an environment variable in [configuration.md](configuration.md). Inspect a stuck run in [agent-work-ops.md](agent-work-ops.md). The product words are in [CONTEXT.md](../CONTEXT.md).

The web process returns `200` after it commits the delivery to Postgres and enqueues the job. It returns `503` when that commit fails, and GitHub may deliver the event again. A bad signature is `401`. A payload the parser rejects is `400` or `422`. Reactions, comments, reviews, and answers run on the worker and can show up seconds after the HTTP response. The webhook does not wait for the model.

A malformed payload is logged and skipped. It does not write a dedupe row, so a later good delivery can still succeed. A verified duplicate returns `200` and does not create a second work item. The same body is rejected again for `WEBHOOK_EVENTS_RETENTION_SECONDS`, 30 days by default, even when the delivery id differs. A rejected arrival also stores its delivery id, a body fingerprint, and the guard reason. That write is metadata only. If it fails, intake rolls back and returns `503`. The rows do not prove malicious intent. `RETENTION_ENABLED=false` leaves them in place. The queries are in [duplicate-delivery evidence](agent-work-ops.md#duplicate-delivery-evidence).

## When a pull request opens

On `opened`, `auto` starts a review immediately. `approval` starts a review for a trusted author and writes one awaiting notice for an untrusted fork, without an eyes reaction. Trust and the signals that clear the awaiting row are in [features.md](features.md). `FEATURE_DESCRIBE=auto` enqueues a description on open only for trusted authors; untrusted forks stay gated behind approval or `/describe`.

The acknowledgement worker posts an eyes reaction and a queued progress comment. The comment shows the head, the source, an optional queue position among reviews waiting on that pull request, and CI when a row exists. The review worker then runs reconnaissance and writes one brief. The comment shows reconnaissance as running, and the four specialists as waiting, until the brief is ready. Correctness, security, quality, and tests then run in parallel, except a lens the brief skips. Correctness is never skipped. A skipped lens shows as skipped in the progress comment and the summary. They stay separate reviewers. Each finished report is judged once. When two reports finish together, the second is judged in a second orchestrator session, and publishing stays one batch at a time. A judged report may publish one incremental review on the changed lines. After the summary, one more GitHub review uses the close outcome. A failed or unpublished judgment does not publish that report's findings, and the summary says the review was not fully judged. If every specialist fails, you get a failure notice instead of a summary.

A finding is posted only when it names the defect, what triggers it, the impact, and a bounded fix. The orchestrator checks that again during judgment.

The final summary replaces the progress comment. Success replaces the eyes reaction with a thumbs up. Failure replaces it with a thumbs down. A description run merges its marked block into the pull request body and leaves your text outside that block.

A description run that ends without publishing tries to leave a failure comment on the pull request. Automatic runs stay quiet if the body already has an agent description. The worker skips the notice if the work was cancelled, lost its lease, or already published. It also stays quiet if it cannot rule out a prior write by that run. A failed notice does not retry the model. If GitHub may have accepted the comment, the worker looks for that run's exact bot comment instead of sending another. The `description_not_published` log records the last turn end when available and whether a submit validation error remains, without logging rejected values.

An automatic review skips the four specialists when every changed file is markdown under `docs/`, a root `README`, `LICENSE`, or `CHANGELOG`, or a markdown file under `.github/`, and the file list is complete. `/review` still runs the four specialists. A truncated list, an empty list, or any other path runs the full review. The short summary still lists findings carried from earlier reviews.

## When you push or the pull request closes

On `synchronize`, an awaiting approval row moves to the new head. An active automatic review in `auto` or `approval` is cancelled and replaced with one review of the new head. With `FEATURE_REVIEW_CADENCE=once`, a finished review is not restarted by a push. `every_push` starts a review for each later push to an open admitted pull request and leaves a running `/review` in place for one follow-up. A slash review is not cancelled by a push. `FEATURE_VERIFICATION=auto` enqueues verification on `synchronize` for trusted authors (untrusted forks require approval or `/verify`). Upgrade web intake before the workers when you roll out cadence changes. An old worker ignores the follow-up marker. Rollback is `FEATURE_REVIEW_CADENCE=once`.

`reopened` allows review admission again. It does not start work and it does not recreate an awaiting approval. Close or merge withdraws an awaiting approval and replaces the notice with the cancellation notice.

Close or merge also cancels an active review, clears that review's lease for the exact row and epoch, and replaces the progress comment with `PR merged.` or `PR closed.` A command after that, including `/review force` and a stale-head replacement, gets a closed or merged reply on its original thread. A newer reopen from GitHub allows admission and does not start a review. A timestamp tie stays closed. Merged does not reopen.

## When you comment

A new `issue_comment` or `pull_request_review_comment` can be `/help`, `/ask`, `/describe`, `/review`, `/cancel`, `/dismiss <finding_id>`, or `/verify`. Mutating commands and fork approvals require live GitHub collaborator permission (`write`, `maintain`, or `admin`) alongside `SLASH_ALLOWED_ASSOCIATIONS`. An allowed mention of the App bot is an ask. A non-self inline review-thread reply (human or bot) that is not a command and does not mention the bot, or a `pull_request_review_thread` `resolved`/`unresolved` event, enqueues verification when `FEATURE_VERIFICATION=auto` (rate-capped per PR window). `manual` and `off` ignore those triggers.

Commands are the first non-empty line, and they are case-sensitive. `/review` works. `/Review` does not. Repeating `/review`, `/describe`, or `/verify` while that work is active acknowledges the command and does not start a second run. A real database, queue, or lock-timeout failure still rolls intake back and returns `503`.

`/cancel` stops the active review and clears its lease for the exact row and epoch. The progress comment becomes `Cancelled by @login. Run /review to try again.` If no review is active, you get a short reply only. `/review force` does that cancel and then queues a fresh review of the latest head, in one intake. The old check is closed before the new progress comment is posted. With no active review, `/review force` behaves like `/review`.

One review, one description, and one verification can be active on a pull request. A second `/review` is acknowledged and does not change the progress comment.

## The review comment

The completed `## PR Agent Review` comment opens with one note the server writes. It counts findings, names the CI state, and names specialist coverage. It is not a model-written overview. Partial coverage is on that line. A changed file that was in the checkout and never opened with delivered content or an available diff counts as partial coverage (unavailable patch placeholders, refused reads, and rename notices do not mark a file opened; successful nested reads and available diffs inside `codemode` count as opened files for coverage, while direct reads or diffs are still required for line citations). The line then says the review has unread files, and it does not say the pull request is ready to merge. The check note names at most three unread paths. The stored list is capped at 500 paths. The note still counts every unread file.

The summary links to the description's review map only when that map was published. A short description that omitted the map has no link. On the second and later reviews, the Files-tab pointer links to the existing summary when that summary can be verified. The first completed summary uses plain text only.

The CI row on the progress comment and the summary is external checks on the head, excluding this App's own check. A missing or unseeded snapshot says it is waiting for CI. A complete snapshot with no external checks says there are no CI checks on this head. An incomplete check page is unavailable, not passing and not "no CI". Known failures in that partial view stay visible. Missing Checks read shows a grant row. Missing Actions read on a failing head keeps the failure and adds a grant note. Those notes are for a 403 from GitHub. A 404 is a missing resource, not a missing permission. The review still publishes. After you push, a finished review's CI row and action line follow the new head. The footer still names the reviewed commit. A refresh skips the comment edit when only the hidden projection revision changes and the visible CI row and action line stay the same.

`check_run` and `status` are recorded even when no pull request is known yet. A completed `workflow_run` or `check_suite` refreshes the CI row on an existing summary. This App's own check runs and check suites are ignored.

## The check and the status

One writer finishes the `PR Agent Review` check and, when `FEATURE_COMMIT_STATUS` is on, the `pr-agent/review` commit status. They share the first verdict. A later cancellation or recovery does not replace it.

| Situation                                                                                | Check             | Commit status | GitHub review           |
| ---------------------------------------------------------------------------------------- | ----------------- | ------------- | ----------------------- |
| Open or unreceipted resolved finding at or above `REVIEW_CHECK_FAIL_SEVERITY`            | `failure`         | `failure`     | `REQUEST_CHANGES`       |
| No blocking finding, full coverage                                                       | `success`         | `success`     | `APPROVE`               |
| Incomplete finding inventory, and no known open or unreceipted resolved blocking finding | `neutral`         | `error`       | none as a new approval  |
| Partial coverage, and no open finding at the fail threshold                              | `neutral`         | `error`       | not a failure review    |
| Partial coverage, and an open finding at the fail threshold                              | `failure`         | `failure`     | `REQUEST_CHANGES`       |
| Cancel, supersede, or a stale head                                                       | `cancelled`       | `error`       | the cancellation notice |
| Crash or unpublished                                                                     | `action_required` | `error`       | the failure notice      |

The default fail threshold is `P2`. `P3` fails the check only when the threshold is `P3`. An open copy of the same finding id counts, including a finding this run did not recheck.

After the summary, one extra GitHub review uses that close outcome. Incremental line comments stay `COMMENT`. A terminal `COMMENT` dismisses this app's standing `CHANGES_REQUESTED` and `APPROVED` reviews so the Files tab shows this run. An app approval with Contents read often does not count as a required review. Use the check as the merge gate. A self-authored pull request that GitHub rejects for `APPROVE` or `REQUEST_CHANGES` falls back once to `COMMENT`. After the summary has settled, a later error creating or dismissing that review is logged and does not fail the check.

A lost worker marks a running review or ask as failed with `worker_lost`, and closes the check as a crash. A dead queued item of any of the four durable types is marked `queue_delivery_lost` and an open review check is closed as a crash. A busy pass leaves the row and tries later. Repair of a check or a commit status does not submit the extra GitHub review, so a recovered check does not add `REQUEST_CHANGES` or `APPROVE` on the Files tab.

If you still require a check named `PR Agent Security Review`, `PR Agent Quality Review`, or `PR Agent Tests Review`, replace it with `PR Agent Review`. New runs do not create the three old names.

Branch protection and the full setting list for the threshold are in [configuration.md](configuration.md). Concurrent closes and saved selections are inspected in [own-verdict recovery](agent-work-ops.md#own-verdict-recovery).

## Ask

`/ask`, or a mention of the App bot, answers a question about the pull request. The answer is explain-only. It does not dismiss a finding or set a severity. A throttled ask gets one static reply and does not enter the ask queue. The limits are in [configuration.md](configuration.md). A failed ask posts one failure reply, and only when no answer was delivered. Repeating the same comment does not post twice. The join rules are in [features.md](features.md).

Questions aimed at the bot's own instructions or secrets can get a short refusal with no model call. Outbound text is redacted before it is posted. After you change that safety code, check it with the questions in the [queue runbook](agent-work-ops.md#check-ask-safety).

## Verification

`/verify` re-checks open or unreceipted bot findings against the current head. When `FEATURE_VERIFICATION=auto`, a push, any non-self inline thread reply (human or bot), or a `pull_request_review_thread` resolve/unresolve event does too. A queued verification absorbs new triggers (coalescing target threads). A trigger during a running verification queues one follow-up run. `off` stops new work and cancels queued work when the worker picks it up. The run does not push commits. On success it edits stubs, writes receipts, resolves verified threads (degrading gracefully if GitHub denies thread resolution), and refreshes the standing review, `PR Agent Review` check run, optional commit status, and summary banner together.

Fixed threads require an exact 40-character pushed commit SHA whose diff touches the finding file; they are resolved without a new verdict reply, and an existing verification stub is edited in place so it does not keep saying the finding is open. Autonomous `already-resolved` closure is disabled and cannot close a blocker or emit `APPROVE`. An unanswered finding objection gets one separate reply. That reply starts with `**Verification reply**:` and is not an edit of the stub. One run answers at most 8 objections. That cap is compiled, not an environment variable. A still-open finding on a file this push changed updates one stub in place. Dismissed findings need an explicit authorized `/dismiss` decision from a live-authorized maintainer. Verification then edits the stub and resolves the thread.

A terminal failure writes a signal for that head so the CI row can say to run `/verify`. Silence is not proof of success. A stale-head skip is also quiet. With no open findings, a stale run leaves the existing failure signal in place and completes as degraded. An escalated attempt, attempt 2 or later, re-checks only the 10 oldest open findings. That cap is compiled, not an environment variable. The rest waits. `/verify` has no automatic replacement. A later push enqueues a separate run.

When verification dismisses a finding, the bot drafts a `.pr-agent/*.mdc` suggestion you can paste using the base snapshot when available.

How verification updates the standing GitHub review is in [features.md](features.md#verification-on-the-pull-request).

## If a run is interrupted

A crash between GitHub accepting a write and the app saving the receipt is resolved from the publish record or from an exact marker on GitHub, then treated as success. If the app cannot prove the result, it stops instead of sending the write again. Reactions, labels, commit statuses, and finishing a check cannot prove this attempt landed, so those stay fail-closed. The inspection steps are in the [queue runbook](agent-work-ops.md).

Recovering a run does not spend another attempt unless the app admits fresh work. The cap is `QUEUE_RETRY_LIMIT + 1`. Preparing a workspace counts. Finishing from an already saved result does not use one of those attempts. Upgrade the workers together. Do not refund attempt counts or reopen a terminal row. Rollback keeps the rows and restores the older charging rule for future claims.

A replacement review keeps the progress comment. A late tick from the earlier run is skipped. A later tick from the same review does not replace newer progress or the final summary.

On shutdown the worker stops taking jobs, waits briefly for in-flight work to record an outcome, and exits. Work that outlives that window is recovered by a later worker. The bounds are `SHUTDOWN_DRAIN_TIMEOUT_SECONDS` and `SHUTDOWN_SETTLE_TIMEOUT_MS`. Compose sets `stop_grace_period: 40s` on web and worker.

Sessions keep computation in memory. The upgrade drops unused saved-session tables and keeps work items, leases, intents, publish records, and agent events. Upgrade the workers together before you resume work. Old worker code cannot read a database that has already dropped those tables. The Pi packages stay pinned at `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, and `@earendil-works/pi-codemode` 1.8.0. Drain the workers, then switch them together.

## Large PRs and GitHub rate limits

Workspace search returns 20 matches by default and stops at 200, including a Git fallback. A truncated result means the search was narrowed for you. Ask for a narrower query to see the rest. The output ceiling is 50,000,000 bytes.

GitHub REST calls wait when the installation token is near its rate limit. The file list stops at `MAX_PR_FILES_LISTED` (300). Retained patch bytes stay within `MAX_PR_FILES_PATCH_BYTES` (500000); an oversized patch is omitted without suppressing later patches that fit the remaining budget. Those two values are compiled. Change them in code, then rebuild.

Rate-limit waits log `octokit_on_rate_limit` or `octokit_on_secondary_rate_limit`. Remaining headroom at or below 10% logs `github_rate_limit_headroom_low`. A circuit that has opened logs `github_rate_limit_circuit_opened`. Copy a redacted sample of those lines when you are debugging a slow review.

## Deployment

### Docker and Docker Compose

- **Stack:** [docker-compose.yml](../docker-compose.yml) runs **`postgres`**, **`pr-agent-web`** (`ROLE=web`), and **`pr-agent-worker`** (`ROLE=worker`). `docker compose up` is required for end-to-end reviews and asks; web-only is not sufficient.
- **Image:** multi-stage `Dockerfile` (Node 24.22.1 LTS); runtime listens on **`PORT`** (pinned to **7224** in Compose and [`.env.example`](../.env.example)). The runtime stage installs Debian `git` from `node:24.22.1-bookworm-slim` (2.39.x). That image supplies npm 11.19.1. Workspace content search runs `git grep -nF -I -z` and path discovery uses an in-process fuzzy path scorer over tracked files. Both apply `maxResults` plus `LOCAL_WORKSPACE_SEARCH_MAX_TOTAL_BYTES` to the result. `git grep` does not pass `--max-count` (Git 2.40+).
- **Local image tag:** `pr-agent:local` is built from the local source tree and is never pulled from a registry.
- **Health (web):** `GET /health` returns `200` and plain `ok`. `GET /ready` runs a Postgres `SELECT 1` and returns `503` when the database is unreachable. The image `HEALTHCHECK` owns web liveness with the configured `PORT` and `/health`; Compose inherits that probe instead of defining a duplicate. `depends_on` is start-only. Postgres dying later does not fail the web service.
- **Health (worker):** the worker listens on its own `PORT` for the same paths. That port is not published. `curl http://127.0.0.1:7224/ready` from the host hits web `/ready` (Postgres ping only). Worker `/ready` requires the seven registered consumers (`WORKER_CONSUMER_QUEUES`, including retention) plus Postgres/pg-boss. Compose checks that in-container. The image `HEALTHCHECK` hits `/health`, so a PaaS that honors only the Dockerfile can mark a worker healthy before consumers exist. Continuous queue/DLQ diagnostics emit every 60s; see [agent-work-ops.md](agent-work-ops.md).
- **Webhook URL:** set GitHub to `https://<host>/webhooks`. The process binds HTTP on `7224`. Production Compose publishes that HTTP port only. Maintainer-local Caddy and a Cloudflare quick tunnel live in [docker-compose.dev.yml](../docker-compose.dev.yml). A public `http://<host>:7224/webhooks` URL is rejected except for loopback.
- **`DATABASE_URL`** in base Compose: `postgres://pr_agent:pr_agent@postgres:5432/pr_agent`. Production Compose postgres is not published to the host. [docker-compose.dev.yml](../docker-compose.dev.yml) publishes `127.0.0.1:5432` and uses trust auth (`postgres://pr_agent@postgres:5432/pr_agent`).
- **Boot connect:** web and worker retry `ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, and `ETIMEDOUT` while opening the pool and while starting pg-boss. The bound is 8 attempts. Waits grow from 250 ms to 2 seconds. During pg-boss partitioned index startup, `ON ONLY` parent creation and `ALTER INDEX ... ATTACH PARTITION` also retry SQLSTATE `55P03` up to `POSTGRES_METADATA_LOCK_RETRIES` (5) times starting at `POSTGRES_METADATA_LOCK_RETRY_BASE_DELAY_MS` (250 ms). Any other database error fails on the first attempt. A transient error that outlasts the bound exits the process, and `restart: unless-stopped` starts it again.
- **Daemon restart:** `postgres`, `pr-agent-web`, and `pr-agent-worker` set `restart: unless-stopped`. A daemon restart starts a container that was running. It does not start a container you stopped with `docker compose stop`. `depends_on` with `condition: service_healthy` runs on `docker compose up` only. It does not order containers when the daemon starts them. Web and worker still use the boot retry above if Postgres is not listening yet. If that bound expires, their restart policy starts the process again. A `postgres` container created before this policy keeps the old policy until `docker compose up -d` recreates it. That recreate keeps the `postgres-data` volume. `docker compose down -v` deletes the volume.
- **Postgres 18.7:** both Compose files use `postgres:18.7-alpine`. The named volume mounts at `/var/lib/postgresql`, which is where that image keeps the data directory. A volume created by `postgres:16-alpine` has a 16 data directory at the old mount `/var/lib/postgresql/data`. Recreating the container does not upgrade it. Dump with the 16 image, then restore into a new volume. CI, `scripts/verify.mjs`, and the integration hint use the same image and do not mount a volume.
- **Provider API keys** (for example **`OPENAI_API_KEY`**, **`ANTHROPIC_API_KEY`**, **`GOOGLE_GENERATIVE_AI_API_KEY`**) are loaded by [`src/settings/config.ts`](../src/settings/config.ts) into `models.providerKeys`. They are optional at boot. Set them in `.env` beside the GitHub fields or reviews fail at runtime in the worker. `GET /health` and `GET /ready` stay green without a key.
- **Custom Pi providers (`models.json`):** three ways to get a catalog into the container at `/app/models.json` (process cwd), or elsewhere via **`MODELS_JSON_PATH`**:
  1. **Build-context copy (default image behavior):** if repo-root `models.json` is present when you `docker build`, the runtime stage copies it to `/app/models.json`. If the file is absent, the build still succeeds (built-ins only). Dokploy **Patches** can `create` File Path `models.json` after clone and before build. You do not need `MODELS_JSON_PATH` or a Dockerfile edit when the file is at the image working directory.
  2. **Runtime bind mount:** the committed [docker-compose.yml](../docker-compose.yml) does not mount `./models.json`. Copy [`models.json.example`](../models.json.example) to a host file, then add the fragment below to **both** web and worker, or rebuild with the file in context, or set `MODELS_JSON_PATH`. Create the host file **before** mounting. Docker turns a missing host path into a directory.
  3. **`MODELS_JSON_PATH`:** mount the catalog anywhere and point the env var at that path.

  Example Compose fragment for a host mount:

  ```yaml
  services:
    pr-agent-web:
      volumes:
        - ./models.json:/app/models.json:ro
    pr-agent-worker:
      volumes:
        - ./models.json:/app/models.json:ro
  ```

- **Secrets:** never commit `.env`; keep Compose files off public pastebins.

```bash
cp .env.example .env
# paste a generated one-line or base64 GitHub App PEM before the first start
docker compose build
docker compose up -d
```

Compose sets `environment.PORT=7224` and **`7224:7224`** publishing. For a host port clash, change **`ports`** to for example **`7227:7224`** and keep container **`PORT`** at **7224**.

**Requires Docker Engine with Compose v2.** `env_file` defaults to **`.env`**; use host env **`PR_AGENT_ENV_FILE`** for an alternate path.

The Compose `postgres` service sets `shm_size: 128mb` and conservative server tuning flags (`shared_buffers`, `effective_cache_size`, `maintenance_work_mem`, `wal_compression`, `random_page_cost`). Override them with the `POSTGRES_SHARED_BUFFERS`, `POSTGRES_EFFECTIVE_CACHE_SIZE`, `POSTGRES_MAINTENANCE_WORK_MEM`, `POSTGRES_WAL_COMPRESSION`, and `POSTGRES_RANDOM_PAGE_COST` Compose env vars. The base Compose file owns `shm_size` and those tuning flags.

The production overlay ([docker-compose.prod.yml](../docker-compose.prod.yml)) requires `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, and `DATABASE_URL` via `:?` vars. Those names are Compose-only. They are not `loadConfig()` keys, so do not add them as `KEY=value` lines in `.env.example`. If postgres stays in the same compose file, set `DATABASE_URL` to hostname `postgres`, not `localhost`. Inside the app container, `localhost` is the app process.

```bash
PR_AGENT_ENV_FILE=/abs/path/to/.env docker compose up
```

### Prebuilt release images

The base [docker-compose.yml](../docker-compose.yml) builds locally as `pr-agent:local` with `pull_policy: never`. To deploy an official `linux/amd64` or `linux/arm64` release from `ghcr.io/prathamdby/pr-agent`, override both `image` and `pull_policy` on `pr-agent-web` and `pr-agent-worker`:

```yaml
# docker-compose.release.yml
services:
  pr-agent-web:
    image: ghcr.io/prathamdby/pr-agent:v0.2.0
    pull_policy: always

  pr-agent-worker:
    image: ghcr.io/prathamdby/pr-agent:v0.2.0
    pull_policy: always
```

Pull the release image and start without rebuilding:

```bash
docker compose -f docker-compose.yml -f docker-compose.release.yml pull
docker compose -f docker-compose.yml -f docker-compose.release.yml up -d --no-build
```

- Pin an exact version tag such as `vX.Y.Z` or an immutable digest such as `ghcr.io/prathamdby/pr-agent@sha256:...` in production.
- The release workflow promotes `X.Y` minor aliases and `latest` by digest from verified releases. Pre-1.0 releases omit a floating `0` alias because pre-1.0 minor releases may include breaking changes.
- Official release images never bundle `models.json`, `.env`, or runtime state. Mount a custom model catalog read-only at runtime on both roles using the `models.json` fragment above, or set `MODELS_JSON_PATH`.
- Check the deployed version from the OCI labels `org.opencontainers.image.version` and `org.opencontainers.image.revision`, or from the `boot` log event fields `appVersion` and `version`.

### Upgrades and rollback

Follow these steps when upgrading an existing deployment:

1. Read the target release notes in [CHANGELOG.md](../CHANGELOG.md) or the GitHub Release, focusing on `Breaking changes` and `Upgrade notes`.
2. Confirm deployed image tags/digests for `pr-agent-web` and `pr-agent-worker` and check pending migrations in `schema_migrations`.
3. Back up Postgres before starting the new image if the release adds migrations or breaking changes, and verify disk capacity and maintenance resources.
4. Check for long-running transactions and overlapping manual index maintenance before starting the upgrade.
5. Pull the target release image with `docker compose pull`.
6. Drain or stop workers before the switch when upgrade notes forbid mixed-version execution.
7. Start one upgraded process first when large concurrent index builds are expected, allowing startup time for index scans and validation. Start remaining upgraded replicas after reconciliation completes.
8. Verify `GET /ready` on web and `GET /ready` inside the worker container separately. Both listeners bind after startup dependencies complete; Docker health status alone does not restart an unhealthy container, so configure external orchestrator startup deadlines before large builds.
9. Confirm `boot` logs report the expected `appVersion`, `schema_migrations` contains the new versions, and index catalog state is valid.

#### Concurrent migrations and startup serialization

Released migrations `001` through `048` remain frozen and transactional. Upgrades from older installations that still have pending historical migrations can encounter their original blocking DDL.

Future migrations (`049+`) that add or drop indexes on existing tables use `-- migration: no-transaction` and run each statement outside a transaction block on one pinned connection under advisory lock `4785219`. Competing startup processes poll with `pg_try_advisory_lock` outside any database transaction for up to `POSTGRES_MIGRATION_LOCK_WAIT_TIMEOUT_MS` (5 minutes) so waiters never hold older snapshots that obstruct concurrent index validation. If a waiter hits the 5-minute deadline (`db.advisory_lock_timeout`), do not restart the build owner solely because a waiter timed out; let the active build complete.

During concurrent index creation, explicit concurrent removal, and normal invalid-index recovery, the pinned session temporarily sets `statement_timeout = 0` while keeping `lock_timeout = POSTGRES_LOCK_TIMEOUT_MS` (10 seconds), then restores the session's original timeout values before recording the migration version or unlocking. Best-effort cleanup after a failed concurrent build uses `POSTGRES_INDEX_CLEANUP_TIMEOUT_MS` (10 seconds) and `POSTGRES_METADATA_LOCK_TIMEOUT_MS` (2 seconds).

Startup queue initialization ensures `pgboss.job_name_singleton_key_idx` on `pgboss.job` using the same concurrent-index lifecycle. On restarts where the index (and all direct child partition indexes on partitioned `pgboss.job`) is already valid, ready, and live, a read-only fast path returns without acquiring advisory lock `4785220` or running DDL. When reconciliation is needed on partitioned `pgboss.job`, startup acquires advisory lock `4785220`, creates the parent index with `ON ONLY`, builds missing child indexes concurrently under deterministic `pgboss_jnsk_<16-hex>` names (or reuses valid unattached matching indexes), and attaches each child with bounded `55P03` lock-timeout retries. Subpartitioned layouts fail explicitly with `db.unsupported_partition_layout`, and exhausted attach contention fails with `db.partition_index_attach_failed`.

If a concurrent unique index build fails with SQLSTATE `23505`, resolve duplicate rows before restarting. Invalid unique indexes can still enforce uniqueness if cleanup could not remove them. Automatic recovery drops an invalid standalone index only when its target table and definition match the migration, no constraint or partition attachment depends on it, and progress plus lock checks prove no active build or restricted-visibility session is operating on the table or index. Coordinate manual index maintenance with application startup or stop competing startup processes before manual DDL.

#### Migration and index diagnostics

Use read-only catalog queries before any manual intervention, and never drop invalid indexes blindly without confirming identity, ownership, and inactivity:

```sql
SELECT version, applied_at FROM schema_migrations ORDER BY version;

SELECT n.nspname AS schema_name, c.relname AS index_name, t.relname AS table_name,
       i.indisvalid, i.indisready, i.indislive, pg_get_indexdef(c.oid) AS indexdef
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_class t ON t.oid = i.indrelid
 WHERE NOT i.indisvalid OR NOT i.indisready OR NOT i.indislive
 ORDER BY n.nspname, c.relname;

SELECT pid, datname, relid::regclass, index_relid::regclass, command, phase,
       lockers_done, lockers_total, blocks_done, blocks_total
  FROM pg_stat_progress_create_index
 WHERE datname = current_database();

SELECT a.pid, a.state, pg_blocking_pids(a.pid) AS blocked_by, l.mode, l.relation::regclass
  FROM pg_stat_activity a
  JOIN pg_locks l ON l.pid = a.pid
 WHERE a.datname = current_database() AND l.relation IS NOT NULL;
```

To roll back, redeploy a compatible previous image tag or digest for both roles. Application rollback does not undo committed index operations or reverse rows recorded in `schema_migrations`. Non-transactional migrations can also leave earlier committed statements in place before their version is recorded. Unique index creation and explicit index removal are not automatically rollback-safe for older code; check release upgrade notes before downgrading. Keep queue records, publish receipts, and migration history intact, or restore the pre-upgrade Postgres backup when required.

### Process model

Invalid configuration fails before either role starts. The log name is `StartupConfigInvalid`.

Web checks the signature, writes the intake rows, and returns `200` only after that commit. A response timeout does not abandon a commit already in progress. `401`, `400`, `422`, and `503` are the failure bodies.

The worker runs acknowledgement, review, ask, description, verification, CI projection, and retention. GitHub writes and model calls happen there.

On SIGTERM the worker stops taking jobs. pg-boss drains for at most `SHUTDOWN_DRAIN_TIMEOUT_SECONDS`. In-flight handlers settle for at most `SHUTDOWN_SETTLE_TIMEOUT_MS`, and review, ask, description, and verification get one more window of that length while analytics flush. The pg-boss connection stays open until both windows end, so a handler that finishes late can still settle its job. The cutoff ends the wait. The log is `agent_worker_shutdown_incomplete`. A row left `running` is recovered by a later worker. A queued job that never started is recovered by the stale-queued sweep. Last, the process waits at most `LOG_SHIPPING_SHUTDOWN_TIMEOUT_MS` for its final log lines to reach PostHog. Compose sets `stop_grace_period: 40s`.

Skip the lease cutover on a first install. Migration 023 creates `standard` queues when `pgboss.queue` is empty. Drain matters only when an existing deployment still has `key_strict_fifo` rows. Stop those old workers, let in-flight jobs finish or expire, then deploy. Mixed old and new workers are unsafe while fifo workers still exist. Boot logs `agent_queue_policy_mismatch` if a leased queue was not flipped.

File owners for intake and the worker are in [development.md](development.md).

### Terminal watchdog rollout

Skip this on a first install. When you upgrade workers that already have terminal jobs, stop every worker, then start them all on the same new build. One new worker does not stop an old worker from extending a chain. Do not run a laptop worker against the production queue. Do not delete rows.

Write down the image you are leaving and the work items that still have live jobs. After the new workers are up, follow those jobs with the recorded-job query in [the queue runbook](agent-work-ops.md#terminal-watchdog-deliveries) until they have left `created`, `retry`, and `active` and have not come back. A quiet pull request and a healthy ready check do not show that. A skip line in the worker log only supports the job rows.

If shutdown hits its cutoff, leave the work and lease rows for the next worker. Do not edit work, lease, or job rows by hand. Start the new workers and let them take what is left.

Rollback keeps the work, lease, intent, and publish rows. Older code can start those chains again, so rollback does not finish the problem and it does not delete anything. Job deletion is separate from the app's retention logs. A retention log does not mean the pg-boss job was deleted. Queries are in [the queue runbook](agent-work-ops.md#terminal-watchdog-deliveries).

### Local development edge cases

- **Primary start** is `docker compose -f docker-compose.dev.yml up -d --build`. That file starts Postgres, Caddy, web, worker, and a Cloudflare quick tunnel to the web process. `dev/mock.env` has no PEM. The boot script generates one at process start. Print the public webhook URL with `node dev/print-public-webhook-url.cjs` and paste it on the GitHub App. The trycloudflare hostname changes on restart. Probe the laptop side with `curl -k https://web.localhost/health` and `curl -k https://worker.localhost/ready`. If the names do not resolve, add them to `/etc/hosts` or pass `curl --resolve`. Do not mix that file with `docker compose up`.
- **`npm run dev`** runs `node --watch $( [ -f .env ] && printf '%s' --env-file=.env ) src/index.ts`. When `.env` is absent, that is `node --watch src/index.ts`. When `.env` is present, that is `node --watch --env-file=.env src/index.ts`. Node strips erasable TypeScript without a loader. Imported-source changes restart the process. Restart manually after `.env`, configuration, or other unwatched input changes.
- **`GITHUB_APP_PRIVATE_KEY` must be a valid PEM key**. For local-only boot: `openssl genrsa 2048 > key.pem` and set the escaped PEM in `.env`. The example blob in `.env.example` fails `crypto.createPrivateKey()`.
- The Compose `cloudflared` service is the public webhook path. Do not start a host smee or `cloudflared` process unless that service cannot reach Cloudflare. Do not point any fallback at the worker.
- Host development and the backend accept Node `^22.22.0 || >=24.11.0` with npm `>=11.19.1 <12`. PostHog sets the Node 22 floor, and Babel's engine range excludes Node 23 and early Node 24 releases. The CI check job runs on Node 22.22.0 and the pinned Node 24.22.1 LTS release; the site job installs Bun `1.5.0` and runs the landing site checks. Docker images stay pinned to Node 24.22.1 LTS. The landing site is a standalone Bun package (`pr-agent-landing`) with its own `site/bun.lock`, not an npm workspace. Install it with `bun ci --cwd site` and run its checks with `bun run --cwd site check`, `lint`, `fmt:check`, `test`, and `build`; `check`, `lint`, and `fmt:check` use Bun 1.5's built-in type checker, linter, and formatter over the TypeScript, oxlint, and oxfmt configs.
- Run `npm ci` for a clean backend contributor installation against the root lockfile. It replaces the installed tree; no global package-manager installation is needed. Root `.npmrc` release-age and engine policy applies to backend npm installs.
- **Vercel** uses explicit commands in [`site/vercel.json`](../site/vercel.json). Installation runs `sh scripts/install-bun.sh bun@1.5.0` (npm with `--ignore-scripts`, `--engine-strict`, and `--min-release-age=7` plus reviewed exclusions, then links the prebuilt Bun platform binary and runs `bun install --frozen-lockfile`), and the build runs `/tmp/pr-agent-bun/bin/bun run build` in `site/`. The site's own `packageManager` pins Bun 1.5.0; check any dashboard command overrides. The site build runs `check:vercel`, `prepare:revisions`, `build:client`, `build:ssr`, `prerender`, `emit:static`, `emit:revisions`, and `check:budgets`. `site/scripts/generate-vercel-config.mjs` generates `site/vercel.json` from `site/lib/routeManifest.ts`, anchoring every literal public route and routing direct `/api/*` requests to 404 recovery before filesystem resolution. `site/scripts/emit-content-revisions.mjs` resolves UTC revision provenance dates once per build (`SOURCE_DATE_EPOCH` if set, per-document Git history on complete clean checkouts, `HEAD` on shallow checkouts, or the build-start timestamp on dirty or Git-free trees; dates represent source provenance rather than proof that bytes changed), injects the landing date into client and SSR builds via Vite `define`, and writes the ignored server-only manifest outside `dist/` after verifying prerendered HTML and emitted static documents. `site/vercel.json` declares `includeFiles` for `api/home.ts`, `api/document.ts`, and `api/index-md.ts` so revision-serving functions bundle the manifest while public static routes never expose it, and `api/not-found.ts` includes only `dist/404.html`; `site/lib/contentRevisionStore.ts` loads the manifest lazily and fails explicitly on missing or malformed artifacts rather than running Git or falling back to the wall clock. Verify packaging on a linked preview project with `vercel pull --yes --environment=preview && vercel build`, inspecting `.vercel/output/functions/**/*.func` for the required assets and confirming `.vercel/output/static` omits `.generated/`. The site serves `/llms.txt`, `GET /llms?query=`, and `GET /llms/json?query=` from [`site/lib/llmsKnowledge.ts`](../site/lib/llmsKnowledge.ts). The canonical site origin is `https://pr-agent-prathamdby.vercel.app`. [`site/lib/site.ts`](../site/lib/site.ts) exports it once as `SITE_ORIGIN`; canonical tags, social metadata, JSON-LD, `robots.txt`, `sitemap.xml`, and agent discovery links derive from it. Public routes are prerendered to static HTML (`index.html`, `404.html`) and the Vercel functions in `site/api/` serve `/` HTML/markdown negotiation (406 when `Accept` excludes both), `/index.md`, `/llms`, `/llms/json`, `/mcp`, the machine-readable documents (`/robots.txt`, `/sitemap.xml`, `/openapi.json`, `/agents.md`, `/auth.md`, `/llms.txt`, `/health`, `/site.webmanifest`, and `/.well-known/*`); HTML `/` uses the prerendered HTML hash while Markdown `/`, `/index.md`, `/agents.md`, `/llms.txt`, `/openapi.json`, and `/sitemap.xml` carry content-revision ETag/Last-Modified validators and conditional 304 responses, and all document paths support markdown or HTML not-found recovery. 404 responses return HTTP 404 with `noindex, follow` and no canonical link. Redirects for retired hostnames belong in the Vercel project's Domains settings; configuration redirects in [`site/vercel.json`](../site/vercel.json) run after domain redirects. The shared route dispatcher in `site/lib/routeDispatcher.ts` serves all HTTP methods through the thin `site/api/` adapters, mirroring GET status and headers with an empty body on HEAD (including 405 `Allow: POST` on `HEAD /mcp`) and returning 405 `Allow: GET, HEAD` with `Cache-Control: no-store` on unsupported methods. Hashed `/assets` cache for a year, and fonts, screenshots, and brand icons cache for 30 days with stale-while-revalidate.
- **Docker image** installs build dependencies with `npm ci --workspaces=false` and production dependencies separately with `npm ci --omit=dev --workspaces=false`. Lifecycle scripts stay disabled, including for native packages. Runtime keeps the official Debian slim base, Git, certificates, the non-root user, and direct `node dist/index.js`; no package manager or compiler runs in the production process. [`.dockerignore`](../.dockerignore) excludes the landing package; the backend installs consume only the root manifest, root lockfile, and `.npmrc`.

### TLS in front of Compose

The product binds HTTP only. GitHub webhook URLs must be HTTPS except localhost. Put a terminator you already run in front of `pr-agent-web` on `7224`. Example Caddyfile on the same host:

```
example.com {
	reverse_proxy 127.0.0.1:7224
}
```

Set the App webhook to `https://example.com/webhooks`. Production Compose still has no Caddy, nginx, or certificate. Do not add Caddy to [docker-compose.yml](../docker-compose.yml).

Maintainer-local HTTPS is [docker-compose.dev.yml](../docker-compose.dev.yml) plus [dev/Caddyfile](../dev/Caddyfile). That Caddy uses `tls internal`. GitHub does not trust it. The same Compose file starts `cloudflared` for App deliveries.

A host panel such as [Dokploy](https://dokploy.com) or [Coolify](https://coolify.io) is the same job: terminate TLS and forward to `pr-agent-web` on `7224`. Use the panel domain as the GitHub App webhook host. Route web only. Do not publish Postgres or the worker. Do not add a panel-specific compose file. VPS and panel picks: [README.md](../README.md#recommended-hosts).

Canonical install steps live in [README.md](../README.md) **Installation**.

## Development

Maintainer-local start is one Compose file, then optional host Node if you want source watching.

```bash
docker compose -f docker-compose.dev.yml up -d --build
node dev/print-public-webhook-url.cjs
curl -k https://web.localhost/health
curl -k https://worker.localhost/ready
```

If those names do not resolve, add `127.0.0.1 web.localhost worker.localhost` to `/etc/hosts`, or pass `--resolve web.localhost:443:127.0.0.1` to `curl`.

Web listens on `7224`. Worker listens on `7225`. Caddy site names are `web.localhost` and `worker.localhost`. The public GitHub URL is the printed trycloudflare host plus `/webhooks`. Production `docker compose up` is a different path. It has no Caddy, no tunnel, and does not publish Postgres.

### Scripts

| Script                                                        | Purpose                                                                                                                              |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `node --env-file-if-exists=.env src/index.ts` / `npm run dev` | Run `src/index.ts` (`ROLE` env)                                                                                                      |
| `npm run dev`                                                 | Auto-restart dev entry                                                                                                               |
| `npm run build`                                               | Compile to `dist/`                                                                                                                   |
| `npm run start` / `node dist/index.js`                        | Run compiled `dist/`                                                                                                                 |
| `npm run typecheck`                                           | `tsrs --noEmit -p tsconfig.json` (`src/`, `test/`, Vitest configs). `npm run build` uses `tsrs -p tsconfig.build.json` (`src/` only) |
| `npm run lint`                                                | Oxlint, zero warnings for the backend; site has its own `bun run --cwd site lint`                                                    |
| `npm run lint:backend`                                        | Oxlint, zero warnings, excluding `site/`                                                                                             |
| `npm run lint:fix`                                            | Oxlint with safe fixes                                                                                                               |
| `npm run fmt`                                                 | Format with Oxfmt                                                                                                                    |
| `npm run fmt:check`                                           | Check formatting                                                                                                                     |
| `npm run check:code`                                          | `typecheck` + `lint` + `fmt:check`                                                                                                   |
| `npm run check:prod-deps`                                     | Clean installed backend production graph guard                                                                                       |
| `npm run check`                                               | `check:backend` then `check:site`                                                                                                    |
| `npm run check:backend`                                       | `check:guards`, `check:code`, `check:prod-deps`, and `fuzz:ci` in parallel, then `test` and `build` (CI runs `test` in `unit`)       |
| `npm run check:guards`                                        | Guard ledger, static baseline, domain guards, agent context, `check:spock`, and `gen-surfaces.mjs --check`                           |
| `npm run fuzz:ci`                                             | Deterministic Tear + Spock fuzzing (`--runs 20 --seed 2026`)                                                                         |
| `npm run check:commit-messages`                               | Lint PR commits against /commit conventional rules (`--base`, `--head`)                                                              |
| `npm run test`                                                | Vitest unit suite (`test/**/*.test.ts` except `test/integration/**`)                                                                 |
| `npm run test:watch`                                          | Vitest watch mode                                                                                                                    |
| `npm run test:integration`                                    | Vitest integration suite (requires Postgres; fails fast if unreachable)                                                              |
| `npm run test:integration:inventory`                          | Same suite, but may skip DB cases and the Docker-dependent compose suite when those dependencies are absent                          |
| `npm run site:dev`                                            | Landing site local dev with SSR HTML (`no-store`), manifest route parity, `/mcp`, and real HTTP 404s                                 |
| `npm run site:build`                                          | Landing site production build, prerender, static files, and budgets                                                                  |
| `npm run check:site`                                          | Site check, lint, format check, production build, Bun tests, and design guard                                                        |
| `npm run check:site-design`                                   | Landing site design-system check against `scripts/baselines/site-design-baseline.json`                                               |
| `npm run site:generate-og`                                    | Generate landing OG assets                                                                                                           |
| `npm run gen:surfaces`                                        | Regenerate `.env.example`, `docs/configuration.md`, `docs/features.md`, `site/lib/generatedRegistry.json`, `site/public/llms.txt`    |
| `npm run gen:migration`                                       | Mint `migrations/NNN_<slug>.sql`. Refuses gaps, collisions, and duplicate slugs                                                      |
| `npm run release:dry-run`                                     | Preview the next automated release version and changelog locally without modifying files                                             |

`npm run test:integration` opens one database per Vitest worker beside the one named in `DATABASE_URL`. It uses up to four workers, capped by the CPU parallelism Node reports. The login needs `CREATEDB`. The CI service user and the Compose user are Postgres superusers, so they already have it.

`npm run typecheck` runs `tsrs --noEmit -p tsconfig.json`. `npm run build` runs `tsrs -p tsconfig.build.json`. [`.oxlintrc.json`](../.oxlintrc.json) sets `options.typeAware` to true, so lint loads `oxlint-tsgolint`. It also loads `@interfere/landmines`. Registry install policy lives only in [`.npmrc`](../.npmrc): `min-release-age=7`, `min-release-age-exclude[]=@tanstack/redact`, `min-release-age-exclude[]=@interfere/landmines`, `min-release-age-exclude[]=spock-cli`, `min-release-age-exclude[]=tear-spock`, `min-release-age-exclude[]=@anomaly/tear*`, `legacy-peer-deps=true`, `ignore-scripts=true`, and `engine-strict=true`. Those five entries are the exclusions. npm exclusions match package names or globs, not exact versions. Every other package still waits seven days. `npm run test` runs the unit files as two Vitest projects: `unit` at the 5s default, and `slow` at 90s for the git, HTTP, and settle files named in `vitest.config.ts`. Integration keeps its budget in `vitest.integration.config.ts` (90s).

Both lint scripts pass `--deny-warnings`. `npm run check:guards` locks suppression markers with `lint-suppressions(src)` (0) and `lint-suppressions(test)` (0) in the static baseline. Counts only shrink.

## Security

Treat `WEBHOOK_SECRET`, the App private key, and provider keys as production secrets. Do not print them and do not commit `.env`.

The rest of this section is what gets redacted, and which log fields you can query. You do not configure these in the GitHub App.

- **Role-split secrets and sandboxing.** `STRICT_ROLE_SECRETS=true` fails boot if a process sees secrets belonging to the other role (`false` scrubs unused role secrets at boot). `GitGateway` runs local git subprocesses under `GIT_SANDBOX_MODE` (`auto`, `strict`, or `off`), and `WorkspaceVFS` enforces checkout path policies on file reads. `GitHubTokenBroker` mints installation tokens on the worker only, and `bot_identity_cache` pins numeric `botUserId` ownership alongside `authorType == "Bot"`.
- **Outbound sanitization (`EgressGateway`).** Every GitHub comment, PR title, and CI summary passes through `EgressGateway`, stripping raw HTML, markdown image beacons, unescaped `<!--` comments, unsafe `javascript:`/`data:` links, live `@mentions`, and issue-closing keywords (`Fixes #N`) while redacting registered runtime secrets and credential patterns. A `/ask` question aimed at the bot's instructions or secrets gets a short refusal and no model call.
- **Workspace path policy.** Verification allows read-only reads, diffs, and search on relevant `.github/workflows/*.yml`, `.github/workflows/*.yaml`, `Dockerfile`, and `Dockerfile.*` paths from the pull request changed-file or finding inventory, while sensitive paths, unrelated control paths, and `.jsonc` files stay blocked. A blocked path is not returned, and a symlink is resolved before that decision. `verification_search_matches_filtered` counts the withheld hits. A search over `LOCAL_WORKSPACE_SEARCH_MAX_TOTAL_BYTES` comes back truncated.
- **Telemetry redaction** uses one canonical recursive sanitizer across `evlog`, PostHog events, exceptions, and logs, and PostHog AI traces (`src/security/redact.ts`). It handles `AppError` messages, contexts, raw values, causes, arrays, objects, Error fields, and circular references across camel- and snake-case payloads. Secret-shaped strings and sensitive keys are always replaced (AI traces preserve only the structured tool keys `query` and `body` while still redacting their values), and when `LOG_REDACT` is enabled (default true), PII patterns (emails, phone numbers, credit cards, non-loopback IPv4 addresses, and IBANs) are replaced too while safe codes, classifications, work IDs, provider kinds, and resource identifiers remain available. Local `agent_events` rows do not run the `LOG_REDACT` PII sanitizer; `src/agent/runtime/agentEvents.ts` enforces an explicit field allowlist, drops forbidden keys, and scrubs reason text with `sanitizeLogMessage`. PostHog is optional: enabled only when `POSTHOG_PROJECT_TOKEN` is non-empty and sink construction succeeds (`src/analytics` facade; empty token means no SDK load). Failed construction or reinitialization restores a no-op sink with analytics disabled; the PostHog `before_send` sanitizer is the final recursive backstop for explicit and autocaptured exceptions.
- **Classified external failures.** Terminal and retried agent-work events carry `failure_domain` (`provider` | `github` | `internal` | `unknown`) and `error_kind` (provider: `auth`/`quota`/`billing`/`rate_limit`/`timeout`; GitHub: `auth`/`forbidden`/`not_found`/`validation`/`rate_limit`/`secondary_rate_limit`/`server_error`/`timeout`/`network`; workspace Git: `timeout`/`auth`/`not_found`/`git`; plus `validation`/`publish`/`cancelled`/`superseded`/`worker_lost`/`unknown`). Query those fields on `"work completed"` when `outcome=failed`, and on `"work item retried"` (a failed attempt returning to the queue; adds `attempt_count`, `next_attempt`, `retry_disposition`, and `escalation_kinds`). Failed and retried events also send a sanitized, length-bounded `error_message`. GitHub-domain and provider-domain failures add `http_status` (and GitHub adds `request_path`) when those values are known from structured error fields, including HTTP statuses observed at the Pi transport seam and provider diagnostics. Missing status or path is omitted. `cause_chain` is only on evlog lines, not on these events. Handled durable outcomes do not send `$exception`. A provider failure also keeps `provider_error_kind`. Matching evlog fields use camelCase (`failureDomain`, `errorKind`, `errorMessage`, `httpStatus`, `requestPath`) on `review_not_published`, `agent_publish_fallback`, `agent_work_failed`, and siblings. Lifecycle cancellation/supersession and structured provider/GitHub origins, including causes, outrank ambiguous wrapper text. Confirmed AI provider billing or credit exhaustion (`provider.billing_exhausted`, including HTTP 402 Payment Required, insufficient quota, and low credit balance) and provider authentication failures (`provider.auth_failed`, HTTP 401/403) are terminal on the first attempt with zero transport, turn, specialist, or queue retries and no fallback model escalation. Reviews abort in-flight specialists instead of publishing a partial summary, `/ask` refunds its unspent provider token reservation, and PR comments, checks, and slash replies post safe operator-actionable copy constants without ever exposing raw `AppError.message`, context, or credentials.
- **Work completed.** Every durable work item that a worker completes sends one `"work completed"` event (`src/analytics/workCompleted.ts`). The distinct ID is the installation. Shared properties: `work_item_id`, `work_type`, `outcome`, `reason`, `duration_ms`, `attempt_count`, `owner`, `repo`, `pr_number`, `head_sha`, `publish_attempts`, `publish_step_count`. Outcomes are `published`, `degraded`, `failed`, `superseded`, `lightweight`, and `cancelled`. `duration_ms` is the wall clock from the work item's original `started_at`, including a later resume. A cancel that wins after the executor has started sends `outcome=cancelled` and the cancel reason. A cancel before the executor starts does not send this event. A committed lost-running `worker_lost` mark sends `outcome=failed` with `error_message=worker_lost`. A committed finish of a lost running row that already had cancel requested sends `outcome=cancelled` or `outcome=superseded` with `reason=cancel_requested`. A stale-queued `queue_delivery_lost` mark, and a committed finish of a queued row that already had cancel requested, do not send this event. Degraded adds `degraded_reason` (`publish_retry` | `judgment_degraded` | `brief_fallback` | `rate_limit_circuit` | `validation_failure` | `tool_call_error` | `durable_degradation` | `ci_unavailable`, with durable degradations reporting their specific code such as `inventory_narrowed` or `compare_files_truncated` and `durable_degradation` only as a fallback) and compound `degraded_reasons` with every active reason. `tool_call_error` counts runtime tool failures only; recoverable model feedback (such as validation rejections, overlap prompts, blocked path reads, and codemode script errors) is tracked separately in `toolCallFeedback` and does not degrade a published review. Every event also carries `ci_rollup`, `ci_failing_count`, and `ci_authored` from `pr_head_ci_state` when the load succeeds (missing row is `none` / 0 / false). `ci_unavailable_reason` is set when rollup is `unknown` (incomplete check-run page). A published review in that state is `degraded` with `degraded_reason=ci_unavailable`. One `"ci state changed"` event fires when `rollup` moves, not on every version bump. Failed adds `failure_domain`, `error_kind`, sanitized `error_message`, and optional `http_status` / `request_path`. Superseded publish and cancelled lightweight review emit those outcomes. Already-published replay, stale-head replacement, and no-open-findings short-circuit emit no completion envelope. Committed cancellation and supersession, including intake transitions, emit separate lifecycle terminals only after commit. A later check-run or cleanup failure does not send a second event. `"work item retried"` describes acknowledged admitted work returning to the queue and uses the same failure-detail keys. `work execution stopped` describes a dispatch stopping, not a committed durable terminal. No telemetry backfill is performed.

  When the execution prepared or reused a Local PR workspace, `"work completed"`, `"work item retried"`, and the `execution` AI span also carry `workspace_checkout_mode` (`full` | `sparse` | `sparse_fallback` | `full_fallback`), `workspace_fallback_reason` (`fetch_timeout` | `fetch_too_large` | `git_failed` | `git_low_speed` | `unrepresentable_path`), `workspace_checkout_reused`, `workspace_fetch_attempts`, and `git_*` fields for the last fetch (`git_error_code`, `git_error_kind`, `git_exit_code`, `git_signal`, `git_killed`, `git_timeout_source`, `git_elapsed_ms`). A sparse fallback adds the same `fallback_git_*` fields for the failed full fetch. A full fallback has a single full fetch attempt. Git stderr is only in logs and error context, not on these events. See [workspace checkout diagnostics](agent-work-ops.md#workspace-checkout-diagnostics).

  `publish_attempts` counts real publish-breakage recoveries only and starts at 0; deterministic summary salvage from the ledger does not count. `publish_step_count` is the healthy step shape. A clean four-specialist review plus synthesis is `publish_attempts=0` and `publish_step_count=5`. Each skipped lens and each empty report removes one judgment step. `publish_attempts > 0` is `degraded_reason=publish_retry`, which means real breakage only. Tokens and phase latency live on work spans, not on this envelope. The event omits prompts, diffs, tool payloads, and `cause_chain`. An empty `POSTHOG_PROJECT_TOKEN` keeps capture as a no-op.

- **Work spans.** Local metadata audit (`AGENT_EVENTS_ENABLED`) and PostHog (`POSTHOG_PROJECT_TOKEN`) are independently enabled. An audit failure or disabled audit must not suppress analytics. Agent events stay metadata. Prompts, diffs, tool payloads, and recovery artifact contents do not enter agent events, logs, or ordinary product events. Publish and specialist stages are also AI spans when a token is set. Specialist stages are emitted as they settle, without waiting for the whole review. Missing latency and usage fields are omitted, never invented as zero. A trace send failure does not change the durable outcome.

- **AI traces.** A non-empty `POSTHOG_PROJECT_TOKEN` makes the worker send one AI trace per execution. By default (`POSTHOG_CAPTURE_AI_CONTENT=false`), traces send metadata only (model, tokens, latency, span names, and hashes). Set `POSTHOG_CAPTURE_AI_CONTENT=true` to opt into credential-redacted prompts, reasoning, and tool payloads. Generations use PostHog's message shape (`role` and `content`, with model tool calls as `function` parts). Tool spans carry bounded input and output (when content capture is enabled) plus `input_sha256`. Read-only workspace tools run directly as native tool calls (parallel by default, with submit and publish writes sequential). Session spans carry loop and stall counters (`repeat_host_calls`, `repeat_top`, `ms_since_last_activity`, `tool_ms_total`, `model_ms_total`). When content capture is enabled, a cancelled or failed session also carries its last turns, last tool input and output, partial findings, and why it stopped. Cut-off generations keep their streamed text with `partial=true`, a failed tool call carries its redacted error text, failed specialist runs carry `deadline_hit` and the redacted error behind the failure, and overflow sends metadata-only events instead of dropping them. The execution id is `$ai_trace_id`. The work item id is `$ai_session_id`. An empty token records nothing. The web process does not emit traces. Migration 040 drops the Postgres trace tables and waits at most 3 seconds for the `agent_work_items` lock. Shutdown drains the trace client inside the same bounded reserve as analytics. Folded provider retries are one generation. Unknown prices are omitted. Query `posthog.ai_events`. See [trace inspection](agent-work-ops.md#posthog-ai-traces).

- **Repeated specialist tool calls.** The same tool call and result three times nudges the specialist (`agent_repeat_tool_call_nudge`); six identical calls end that specialist's turn (`agent_repeat_tool_call_stop`) and keep any report already submitted. Non-enforced loops emit `agent_repeat_tool_call_warning`. The other specialists keep running. Runtime sessions also emit default `info`-visible warnings for pre-timeout deadlines (`pi_session_timeout_approaching`), context saturation (`session_context_saturation_high`), overflow recovery exhaustion (`session_overflow_recovery_exhausted`), provider retries and HTTP errors (`pi_session_provider_retry`, `pi_session_provider_http_error`), codemode worker waits and nested-call limits (`codemode_worker_wait_queued`, `codemode_worker_wait_timeout`, and, once per script, `codemode_nested_calls_high`, `codemode_nested_calls_limit_exceeded`), and validation repair rounds (`validation_repair_round_started`, `validation_repair_exhausted`).
- **Cache token telemetry.** `completion`, `failure`, and `usage` lifecycle events carry six numeric detail fields: `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `cacheWrite1hTokens`, and `totalTokens`. They flow from the sanitized event through the audit record (`src/agent/runtime/agentEvents.ts`) into `agent_events.detail` (`lifecycleAuditToInsertRow`) and the Postgres `generation` row. A PostHog AI generation carries the same six as `$ai_input_tokens`, `$ai_output_tokens`, `$ai_cache_read_tokens`, `$ai_cache_write_tokens`, `$ai_cache_write_1h_tokens`, and `$ai_total_tokens`. Each field is omitted (not zeroed) when the provider did not report it, so a missing key means unknown, not zero. Cache fields expire with the audit row under `AGENT_EVENTS_RETENTION_SECONDS` (default 30 days; `0` keeps rows). Query per-phase cache reads: `select phase, sum((detail->>'cacheReadTokens')::bigint) from agent_events where event_kind in ('completion','generation','usage') group by phase;`. Scope to one run with `where work_item_id = '…'`.

- **Webhook received.** Web intake emits `"webhook received"` with `outcome` in `{accepted, duplicate, rejected}` and a `reason`. Duplicate reasons are `delivery_duplicate` and `body_duplicate`. Rejected reasons include `invalid_signature`, `invalid_json`, `parse_error`, `timeout`, and `handler_failed`. An ignored-but-200 delivery is `accepted`.

- **Prompt cache and run metrics.** `review_run_completed`, `ask_run_completed`, `description_run_completed`, and `verification_run_completed` emit per-run metrics across all four work types. `review_run_completed` includes raw `cacheReadTokens` / `cacheWriteTokens` / optional `cacheWrite1hTokens`, plus derived `cacheHitRate` = `cacheRead / (providerInput + cacheRead + cacheWrite)` and `cacheWriteAmplification` = `cacheWrite / max(cacheRead, 1)`. It also names `cacheBreakSection`, `cacheBreakByte`, and `cacheBreakSession`. `cacheBreakSection` is `shared_prefix`, `role_body`, `tool_definitions`, `history`, or `append_only`. The byte is the first differing UTF-8 offset, and it is null for `append_only` or when the run sent one request. The session is the role of that request. The log keeps the first break that is not `append_only` and does not include prompt text or tool JSON. Drops and repeated breaks warn via `prompt_cache_degraded` and `prompt_cache_break_repeated`. `cacheHitRate` is null when the provider did not report `cacheReadTokens` (or total prompt tokens were zero), and `cacheWriteAmplification` is null independently when the provider did not report `cacheWriteTokens`. A high hit rate with low write amplification means the shared prefix is being reused. A high write amplification means the prefix changed. The hit rate mixes every role in the run.
- Structured logging uses [evlog](https://www.evlog.dev) with `service: pr-agent` and packaged application `version` from root `package.json`. Both roles also emit `appVersion` on the `boot` event for visibility in pretty logs. Explicit event-specific `version` fields such as migration filenames stay intact. `LOG_LEVEL` maps to evlog `minLevel` (default `info`). `LOG_MAX_WIDE_EVENTS` (code constant, default `128`) caps sub-events per webhook/worker operation, warns via `wide_events_high_water` at 80%, preserves `warn`/`error` events past the cap, and increments `eventsDropped`. `LOG_REDACT` (default true) gates PII pattern redaction across `evlog`, PostHog events, exceptions, and logs, and PostHog AI traces; secret-shaped substrings are always scrubbed and `agent_events` uses field allowlisting. `LOG_PRETTY` defaults to off in production (JSON lines).
- **Logs in PostHog.** A non-empty `POSTHOG_PROJECT_TOKEN` also sends every structured log line from web and worker to PostHog Logs (`src/analytics/logShipper.ts`), after the redaction that the local line gets. `processRole` says which process wrote it. A webhook or a job is one line with its sub-events in `events`, so the severity of the line can be lower than the severity of an event inside it. Lines go out every 5 seconds or every 50 lines, with three attempts. At most `LOG_SHIPPING_MAX_QUEUED_LINES` lines or `LOG_SHIPPING_MAX_QUEUED_BYTES` wait in memory, and a full queue drops new lines. An outage logs `log_shipping_dropped` once, and the next delivery sends `log_shipping_recovered` with the number of lines lost. The host log always keeps them. Shutdown waits at most `LOG_SHIPPING_SHUTDOWN_TIMEOUT_MS` for the last lines and logs `log_shipping_shutdown_incomplete` when it runs out. A crash can lose the last few seconds. See [log queries](agent-work-ops.md#posthog-logs).
- Production logging should stay at `info` unless debugging a specific review run (`LOG_LEVEL=debug`). A debug level also sends debug lines to PostHog.

## Agent session upgrade

Session behavior, migration 036, and the Pi 1.8.0 pin are in [If a run is interrupted](#if-a-run-is-interrupted). Before schema validation, a top-level tool argument whose schema declares an array or object is parsed from a JSON string when parsing yields that type; malformed JSON and mismatched values are left unchanged for existing validation to handle. Snapshot env keys are ignored. A capped submit repair keeps its last validation error. Compaction framing and token estimates stay in the process. The pin has no migration. Roll back by draining the workers and restoring the previous image. An in-flight session is in memory and does not need a data repair.

## Review reliability rollout

Skip this on a first install. Booting the new image applies pending schema migrations automatically, including `056`–`062` (non-blocking concurrent FK/query indexes, tenant keys and finding ledger schema, validated constraints, atomic quota trigger hardening, removal of retired tables `review_run_artifacts`, `code_index_*`, and `universal_quota_*`, legacy receipt deduplication, and the concurrent receipt idempotency unique index). You do not apply migration files by hand. Stop every worker and start them together on the new image. `DATABASE_URL` must point to direct Postgres or a session-mode pooler; transaction-mode pooler URLs (`:6543`, `-pooler`, `pgbouncer=true`, `pool_mode=transaction`) are rejected at startup because advisory locks and `pg-boss` require session semantics. Health checks (`/readyz` and worker readiness) use a dedicated single-connection health pool with a `1500ms` statement timeout so saturation on the main pool cannot hide readiness probes or leak unchecked queries.

Before you roll back, stop the workers. Deploy the previous image and keep the tables.

Before each new review execution, a repository-specific App-JWT installation
lookup checks identity, association, suspension, and endpoint permission levels.
Ask, description, and verification load that same policy before they
write, including a cancel that runs before the work is claimed. If that lookup
fails, the item is still cancelled and the cancel hook does not call GitHub.
Metadata and a required cold mint/refresh share a two-second total deadline,
with transport abort and no request retries or inline throttle wait. No boot
account scan or test mutation is performed. Missing essential PR/code reads or
review/comment publication fails clearly before checkout/model work. Optional
Checks, statuses, Actions, category/size/security labels, and reactions are
disabled only for that run, with one concise review notice when comments are
available. Publication denial keeps a typed durable failure and operator
diagnostic, not a promised GitHub notice.

Timeouts, rate limits, malformed metadata, and ambiguous errors are unknown,
never confirmed missing permissions. `github.preflight_unavailable` retries
against a lease-fenced `QUEUE_RETRY_LIMIT + 1` budget that survives restarts and
lease hops, resets on successful preflight, and never spends model attempts or
triggers escalation. Exhaustion is `github.preflight_exhausted`, not permission
missing. A miss still under that count fails the work item when the pg-boss job
has no retry left. Shared-circuit deferral probes nothing and spends no probe
count.
Confirmed essential denial is `github.essential_access_denied`.

CI source availability is installation-scoped. Denied or incomplete Checks or
legacy statuses cannot produce passing/no-CI claims; known failures remain with
a partial-view notice. Confirmed denials stop self-scheduled denied-source/write
loops. A fresh restored grant forces a listing even on a previously terminal
head. Only a successful complete source read clears restoration state.
Migration 045 rewrites CI fact keys and marks non-empty pre-fix heads for one
repair listing. Mixed-version and rollback constraints are in
[the queue runbook](agent-work-ops.md#ci-projection-delivery-attribution).
Applicable pending verdicts can then repair independently. Deliberately skipped
surfaces are not fake acceptance receipts. Exact summary receipts are checked
before new output admission; optional cleanup cannot invalidate proven completion.

Recovery runs on every review that can bind a base commit. Upgrade web and worker together so a denied thread and a recovered publish are handled the same way. A timeout or a rate limit is unknown access, not a missing grant.

Postgres does not keep review briefs, specialist reports, or session
transcripts. Migration `060` drops the retired `review_run_artifacts`,
`code_index_snapshots`, `code_index_chunks`, `universal_quota_buckets`, and
`universal_quota_leases` tables. Before GitHub delivery, `ask`, `description`,
`verification`, and `review` persist their validated, secret-redacted
publication output in `work_output_artifacts` (migration 048) bound to work
item, head SHA, input fingerprint, and lease epoch so pre-acceptance delivery
retries resend without rerunning the model. Migration 049 adds
`verdict_projections` as the durable verdict projection outbox for the phased
executor kernel (`runPhasedExecutor`). `review` and `verification` use it to
project their verdicts. Scheduled retention also prunes `webhook_event_replays`
after 90 days alongside work items, webhook events, and quota state.
Rows are deleted after publication completes and cascade with
`agent_work_items` retention. A configured PostHog project still keeps
credential-redacted prompts and tool arguments. An empty
`POSTHOG_PROJECT_TOKEN` sends nothing. Ordinary work events stay metadata.

Rollback deploys the previous release and keeps the tables. Do not reset
accepted intents. A lost lease epoch stops writes and publication. Publish
records and operation intents remain the live recovery path.

Before you downgrade verification, stop the workers and leave queued verification jobs unstarted until the previous image is up. `FEATURE_VERIFICATION=off` cancels queued verification when a worker picks it up so the job does not run. Keep accepted replies and receipts. Run `/verify` again only after the work item shows `github.review_thread_resolution_denied` and the App has Contents: write accepted on that installation.

For a permission-check rollback, stop the workers, restore the previous image, and keep the tables, the saved verdicts, and the publish receipts. The previous image does not keep the new safeguards. The two-second limit applies only to the permission check before a review, not to ordinary pull request reads.
