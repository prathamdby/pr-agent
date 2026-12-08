# Features

Nine `FEATURE_*` settings are the switches you set. Anything else is wiring or tuning. The full list of environment variables is [configuration.md](configuration.md). Defaults match [`.env.example`](../.env.example).

Invalid values fail startup and name the allowed list. A typo does not silently turn a feature off. Old names are ignored: `ENABLE_*`, `*_AUTO_ACTIONS`, `DESCRIPTION_GENERATE_TITLE`, and the retired tuning knobs. There are no aliases.

Describe and verification accept `off`, `manual`, or `auto`. `off` disables the feature. A slash command replies with a notice and nothing runs. `manual` is the slash command only. `auto` adds a fixed trigger. You cannot invent a different trigger.

`FEATURE_ASK` and `FEATURE_TRIAGE` accept `off` or `manual`. `auto` crashes startup. `FEATURE_REVIEW` accepts `manual`, `auto`, or `approval`. `off` crashes startup. Review is the product, so it has no off switch. `/review` works on an open pull request in every review mode.

`FEATURE_REVIEW_CADENCE` accepts `once` or `every_push`. `every_push` together with `FEATURE_REVIEW=manual` crashes startup.

| Setting                  | Values                             | Default    | Spends tokens?         | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------ | ---------------------------------- | ---------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FEATURE_REVIEW`         | `manual` \| `auto` \| `approval`   | `approval` | yes                    | Orchestrated review. `auto` reviews on open. `approval` reviews trusted opens and holds untrusted forks until a maintainer approves. `/review` works in every mode on open pull requests.                                                                                                                                                                                                                                                                |
| `FEATURE_REVIEW_CADENCE` | `once` \| `every_push`             | `once`     | yes, when `every_push` | `once` reviews an admitted open and replaces an active automatic review on a later push. `every_push` also starts a review for each later push to an open admitted pull request. `every_push` with `FEATURE_REVIEW=manual` crashes startup.                                                                                                                                                                                                              |
| `FEATURE_DESCRIBE`       | `off` \| `manual` \| `auto`        | `auto`     | yes                    | Pull request description. `auto` runs when a pull request opens. `/describe` runs it again on demand.                                                                                                                                                                                                                                                                                                                                                    |
| `FEATURE_VERIFICATION`   | `off` \| `manual` \| `auto`        | `auto`     | yes                    | Re-checks open findings on a push, on an authorized maintainer reply in an inline review thread, or on `/verify`. A reply does not cancel a queued or running verification. A reply during a running verification queues one more run. It resolves fixed threads, except one reply to an unanswered finding objection. It edits verification stubs. A terminal failure edits the CI cell or one stub line. `off` does not cancel work already queued.    |
| `FEATURE_ASK`            | `off` \| `manual`                  | `manual`   | yes                    | `/ask` and a mention of the App bot.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `FEATURE_TRIAGE`         | `off` \| `manual`                  | `manual`   | yes                    | `/triage` applies a fix. `/triage preview` then `/triage all` applies the stored preview. The preview is required before the bulk apply.                                                                                                                                                                                                                                                                                                                 |
| `FEATURE_REVIEW_LABELS`  | `off` \| `size` \| `size+security` | `size`     | no                     | Size and security labels. `off` still syncs `Category: bug`, `security`, `performance`, or `style` when a finding has a category or a managed category label already exists.                                                                                                                                                                                                                                                                             |
| `FEATURE_COMMIT_STATUS`  | `false` \| `true`                  | `false`    | no                     | Posts `pr-agent/review` on the pull request head. `pending` when admitted review work starts, even if Checks access is missing. `success` or `failure` from published findings. `error` on cancel, supersede, a stale head, a crash, an unpublished review, a published `neutral` when earlier findings cannot be loaded, or partial coverage, unless an open finding is already at or above `REVIEW_CHECK_FAIL_SEVERITY`. Then the status is `failure`. |
| `FEATURE_TITLE_REWRITE`  | `false` \| `true`                  | `true`     | no                     | Applies to every description publish, including the default run on open, not only `/describe`. Rewrites the title as an imperative sentence, with no type prefix, no trailing period, and at most 60 characters. Set `false` to keep the existing title.                                                                                                                                                                                                 |

Local Compose uses these same defaults. It does not add a feature key.

## What runs on its own

Review and describe run when a pull request is opened, in the modes above. Verification runs on every push, and when an authorized maintainer replies in an inline review thread, when `FEATURE_VERIFICATION=auto`.

`approval` is the default for review. A trusted open spends review tokens. Set `manual` to stop that. Trust means a same-repo head, or an author associated as `OWNER`, `MEMBER`, or `COLLABORATOR`. A fork author associated as `CONTRIBUTOR`, `NONE`, `FIRST_TIME_CONTRIBUTOR`, or `FIRST_TIMER` waits for a pull request approval or `/review`. A starting workflow does not admit that author. A missing association or a deleted fork is untrusted.

An untrusted fork gets one awaiting notice and no eyes reaction. With Actions: Read, the first `workflow_run` `in_progress` for `event=pull_request` on that head admits the row, except for those four author associations. A submitted approving review from a non-bot reviewer in `SLASH_ALLOWED_ASSOCIATIONS`, or `/review`, approves that record once. A completed workflow run never approves it. Later signals do nothing. Pull requests that are already open are not backfilled. Comment `/review`.

`auto` reviews every open and does not check trust. `once` is the default cadence. A push while an automatic review is still running cancels that review and replaces it with one for the new head. A push after the review finishes does not start another review. `every_push` starts a review for each later push to an open admitted pull request. A running `/review` is left alone, and the next automatic review uses the newest commit. A burst of pushes while a review is already running still collapses to that one next review. A push never cancels a slash review. `FEATURE_VERIFICATION=off` does not auto-resolve a fixed thread, and a later review can still fail the check on a finding that is already fixed.

## Commands

Slash commands are case-sensitive. The command must be the first non-empty line of a new comment. Who may run them is `SLASH_ALLOWED_ASSOCIATIONS`, default `OWNER,MEMBER,COLLABORATOR`. A mention matches the App bot login, `{slug}[bot]`, not the literal string `@bot`. A mention inside a `>` quote line or a fenced code block, including its delimiter, is an example and starts nothing. Decision: Pratham, 2026-12-08.

`/review` starts a review on an open pull request. A second `/review`, `/describe`, `/triage`, or `/verify` while that command's work is still active is acknowledged and does not start a duplicate. If a cancellation or a completion wins that race, a fresh command can start. `/ask` and `/help` do not use that gate.

`/review force` cancels any queued or running review and starts a fresh one on the latest commit. Concurrent restarts are applied in the order they were accepted. An ordinary `/review` still deduplicates against an active slash review.

`/cancel` stops the active review. The worker's final publication check blocks new review output once it sees the cancellation. A request already in flight cannot be withdrawn. The cancellation notice and the check closure still run. There is no extra feature mode for cancel.

`/ask` answers one comment. A repeated delivery of the same `/ask` or App-bot mention joins the retained run, in any status, with no second answer and no second quota charge. A new comment is a new question, even when the text matches. The join lasts until `AGENT_WORK_RETENTION_SECONDS` deletes the work item.

An ask answer cut off by the model's output limit is retried as a shorter answer without tools, at most twice. If it is still cut, the reply says it may be incomplete.

After the app accepts a close or a merge, automatic review intake, `/review` including `force`, and a stale-head replacement cannot start another review. A command on a closed pull request asks you to reopen it. A command on a merged pull request is refused. A newer reopen from GitHub allows review again and does not start one by itself. Equal close and reopen timestamps stay closed. Other features keep their own rules. Coverage and rollout limits are in [operations.md](operations.md).

## Checks, status, and labels

`FEATURE_COMMIT_STATUS` and the `PR Agent Review` check share one writer. A crash concludes the check as `action_required`. Any open finding at or above `REVIEW_CHECK_FAIL_SEVERITY` concludes it as `failure`, including a finding from an earlier review that this run did not recheck. The default threshold is `P2`. `P3` fails the check only when the threshold is `P3`. When earlier findings cannot be loaded and none is known to block, the check is `neutral` and the status is `error`, never `success`.

Concurrent attempts to finish a review keep the first verdict. A later cancellation or recovery does not replace it. The optional commit status uses that same verdict. Crash recovery waits its turn with lease renewal and restarted jobs. A busy or timed-out pass leaves the review alone and tries again later.

`FEATURE_REVIEW_LABELS=off` stops size and security labels only. Category labels still sync. A missing label grant also stops category labels, even when the setting is `off`.

Each new review checks the App's current grants for that repository. Missing code or pull request reads, or missing permission to publish the review or the conversation, stops the run before checkout and before a model call. Checks, statuses, Actions logs, labels, and reactions degrade on their own. They do not change feature settings or other work types. Contents write is for triage pushes, not for reviews. An unknown access check retries and does not spend a model attempt. Finishing from an exact saved receipt does not need a new publication grant.

If a check, label, or reaction never went out because a grant was missing, restore the grant and run `/review` again. A post that already landed, or that might have landed, is retried on that new review. A check that already failed stays failed until that new review finishes. Restoring a grant does not clear it.

## Verification on the pull request

With no open findings, verification skips the model after it checks the live head. A run for an older head completes as degraded instead of clean, and it leaves any existing verification failure signal in place.

After it acts on threads, including the shortcut for threads that are already resolved, verification updates this app's standing GitHub review only when the verdict changes. A fresh complete inventory with no blocking findings replaces `CHANGES_REQUESTED` with `APPROVE`. A reopened blocker replaces `APPROVED` with `REQUEST_CHANGES`. An open copy of the same finding id at or above the check threshold is a blocker even when the oldest thread for that id is resolved or below the threshold. The review check counts that same open copy.

If the finding list is incomplete, or the verdict did not change, the standing review stays as it is. An incomplete thread read is logged as `thread_resolution_degraded` and does not approve. A known blocker in that partial list may still request changes. That pass approves only when it finished and every thread it still owns is resolved. Anything else incomplete leaves the standing review unchanged and is only in the worker log. An active full review takes precedence. If the lock times out, the update is skipped and the run still succeeds. Checks and commit statuses are not refreshed. An app approval may not satisfy a required-review branch rule.

A typed GitHub denial while resolving a review thread stops verification. It does not claim the thread was resolved. A reply that was accepted before that denial stays accepted. The denial is not permission to post the reply again. Confirm the App's permissions and installation access, then run `/verify` again.

## Findings

Each published finding carries a hidden id on GitHub. Every run rebuilds the open findings from GitHub, so a wiped database does not post them again. A dismissed finding stays dismissed on that pull request. Nothing carries to the next pull request. Durable preferences belong in `.pr-agent/*.mdc`.

Review resolves only a proven duplicate. When two open bot threads report the same defect in the same file on overlapping lines, the review keeps one thread. It prefers the thread a person has replied on, otherwise the oldest. Each copy gets one `Tracked in` reply with a hidden receipt and is resolved, unless someone has replied on it. Then it is linked and left open, and the kept thread takes the higher severity. Two threads with the same finding id are cleaned up the same way without the model. The summary lists the result under `Resolved this run`. Nothing is cleaned up while the finding inventory is incomplete.

`REVIEW_TESTS_EVIDENCE` is tuning, not a `FEATURE_*` mode. It defaults to off. When it is true, a tests coverage gap must name paths that specialist actually read. Path checks apply either way.

## Recovery

Recovery is part of review. It is not another feature switch. A restart can reuse a validated brief or report. Evidence is read again. Publication uses the normal gates. It does not restore a transcript. Details are in [configuration.md](configuration.md).

Recovering a run does not spend another attempt unless the app starts another work attempt. An interrupted work attempt still counts. A previously failed run is not reopened by itself.

After an interrupted publish, the app checks the saved result and the evidence it has. If it cannot confirm the result, it stops that run instead of repeating the change. An unpublished review gets the usual failure notice. An existing published summary is kept. A failed or incomplete evidence read can retry.

A replacement review owns the progress comment. A late tick from the earlier run is skipped or rejected. A late older tick from the same review does not replace newer progress or the final summary.

If a stale review fails before it hands off its replacement, that pending replacement is cancelled even when it has just started or a delivery races the abort. A replacement that was handed off stays. An unconfirmed cancellation is logged as an error. Retrying a stale review keeps changes already saved on its replacement.

Describe, verification, and triage share a bounded repair when a submit fails validation. Each turn allows one terminal submit attempt and one repair, and finalized tool arguments that are not a JSON object are rejected before execution. If a repair hits its tool budget without submitting, the last validation error is kept for the next repair and for the final diagnostic. On a short description the review map is omitted entirely, including an empty file list; a larger one drops files the workspace does not contain and caps the rest. Ask is a direct session. Session computation stays in memory. Durable work and publication recovery stay on work items, operation intents, and publish records. A validated review artifact is a separate store for structured output. It is not a saved session.
