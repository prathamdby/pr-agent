# Formal verification and fuzzing

PR Agent checks its core protocols with [Spock](https://spock.leostera.dev) formal specifications under `spec/` and property-based trace-conformance fuzzing under `fuzz/`.

## Spock specifications

Run all code-anchor checks, spec formatting checks, and formal models:

```bash
npm run check:spock
```

`npm run check:guards` (and therefore `npm run check`) runs `npm run check:spock` automatically. The `spock` binary comes from the `spock-cli` devDependency. The unbounded inductive proof in `spec/pr_actor_lease_proof.spock` also needs `z3` on `PATH` (for example `brew install z3` or `apt install z3`).

| Spec                                   | Scope                                                                                                         | Models                                                                                                                                                            |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec/pr_actor_lease.spock`            | `pr_actor_leases` acquire, renew, expire, cancel, supersede, pre-HTTP fence, and `publishOnce`                | `safety`, `exactly_once`, `supersede`, `broken_fence`, `bug_steal_live_lease`, `recovery_and_history`                                                             |
| `spec/pr_actor_lease_proof.spock`      | Unbounded inductive proof over arbitrary workers and epochs                                                   | `unbounded_safety` (Z3, 136 obligations)                                                                                                                          |
| `spec/operation_intent.spock`          | `publishOnce` crash recovery, `failed` vs `outcome_unknown`, typed and void callers                           | `typed_safe`, `void_safe`, `history_check`, `bug_remutate_on_unknown`                                                                                             |
| `spec/rate_limit_circuit.spock`        | Local and shared GitHub rate-limit circuit breaker and cooldown monotonicity                                  | `safe`, `bug_hydrate_overwrites_local_open`, `bug_hydrate_shrinks_cooldown`                                                                                       |
| `spec/work_item_lifecycle.spock`       | Durable work item state machine, retry backoff, cancellation, superseding                                     | `safe`, `liveness_recovery`, `bug_complete_ignores_cancel`                                                                                                        |
| `spec/ask_quota.spock`                 | Per-PR and global `/ask` quota reservations, refunds, and receipt idempotency                                 | `safe`, `drain_recovery`, `bug_double_charge_receipt`                                                                                                             |
| `spec/review_admission.spock`          | First-time contributor / non-member review admission and slash approval                                       | `safe`, `history`, `bug_workflow_ignores_flag`                                                                                                                    |
| `spec/ci_rollup.spock`                 | CI check fact rollup, snapshot classification, and source-availability projection                             | `safe`, `bug_without_source_availability_projection`                                                                                                              |
| `spec/pr_repository_view_cache.spock`  | Reference-counted PR repository checkout cache and eviction                                                   | `safe`, `recovery`, `bug_cleanup_while_in_use`                                                                                                                    |
| `spec/finding_lifecycle.spock`         | Review finding lifecycle, blocking conclusion, and inventory completeness                                     | `safe`, `bug_post_on_incomplete`                                                                                                                                  |
| `spec/evidence_ledger.spock`           | Review evidence line-range coverage and atomic descriptor revalidation                                        | `safe`, `bug_unatomized_revalidation`                                                                                                                             |
| `spec/review_verdict.spock`            | Own-verdict coverage outcomes and GitHub check, commit status, and review event surfaces                      | `safe`, `bug_approve_on_partial`                                                                                                                                  |
| `spec/save_then_publish.spock`         | Uniform save-then-publish artifact reuse, head-SHA staleness, and lease-epoch fencing                         | `safe`, `bug_stale_head_publish`, `bug_stale_epoch_publish`, `bug_invalid_publish`                                                                                |
| `spec/executor_kernel.spock`           | Phase-separated executor kernel atomic commit, recovery, and verdict projection outbox                        | `safe`, `bug_stale_epoch_commit`, `bug_split_commit`, `bug_project_without_commit`                                                                                |
| `spec/progress_comment_revision.spock` | Specialist progress ladder and the summary-comment publisher skip rule                                        | `safe`, `bug_older_overwrite`, `bug_older_specialist_step`                                                                                                        |
| `spec/verification_engine.spock`       | Verification Engine v2 receipt-backed closure, stale-head, coalescing, and auto-reply rate cap                | `safe`, `bug_trust_external_resolve`, `bug_unbounded_auto_replies`                                                                                                |
| `spec/webhook_intake.spock`            | Webhook HMAC signature gating, delivery/body deduplication, and cross-delivery replay rollback                | `safe`, `bug_orphan_event_on_replay`, `bug_no_body_replay_dedupe`                                                                                                 |
| `spec/verification_authority.spock`    | Verification finding closure authority (`fixed` pushed SHA, explicit `/dismiss`, disabled `already-resolved`) | `safe`, `bug_allow_already_resolved_closure`, `bug_fixed_without_touching_sha`, `bug_dismiss_without_live_authorization`                                          |
| `spec/prompt_trust_lattice.spock`      | Trusted system prompt vs untrusted nonce-enveloped inputs and compaction taint preservation                   | `safe`, `bug_compaction_promotes_taint`, `bug_raw_untrusted_input`                                                                                                |
| `spec/finding_ownership.spock`         | Bot finding and receipt ownership (`authorType == Bot` and numeric `authorUserId == botUserId`)               | `safe`, `bug_slug_only_ownership`, `bug_missing_bot_type_check`                                                                                                   |
| `spec/outbound_markdown.spock`         | `EgressGateway` outbound GitHub markdown and title sanitization and secret redaction                          | `safe`, `bug_bypass_html_and_image_sanitization`, `bug_bypass_html_comment_escape`, `bug_bypass_mention_and_closer_neutralization`, `bug_bypass_secret_redaction` |

Each behavioural spec includes at least one negative `expect = invariant(...)` model. That model checks that weakening a protocol guard produces a real counterexample. `spec/pr_actor_lease_proof.spock` is the unbounded proof, not a negative model.

`spec/rate_limit_circuit.spock` pins `THRESHOLD = 3` to `RATE_LIMIT_CIRCUIT_THRESHOLD`. `spec/verification_engine.spock` pins `MAX_AUTO_REPLIES = 2` on its own. That 2 is the finite-model bound (`recent_auto_triggers` is `0..=4`), not a drifted copy of `VERIFICATION_AUTO_REPLY_MAX_PER_WINDOW` (6). Do not raise the spec bound to 6.

Format specs after editing:

```bash
./node_modules/.bin/spock fmt spec
```

## Fuzzing harness

The fuzzing harness under `fuzz/` uses `@anomaly/tear` for shrinking property-based testing and `tear-spock` to check real runtime execution traces against the Spock specifications. `fuzz/targets/securitySanitization.ts` also fuzzes untrusted delimiter escaping, trust-header neutralization, secret/telemetry redaction, and `EgressGateway` outbound sanitization (`github_markdown` and `github_title`).

Run all targets (CI and `npm run check` run a deterministic pass via `npm run fuzz:ci`):

```bash
npm run fuzz
```

List available targets:

```bash
npm run fuzz -- --list
```

Run one or more specific targets:

```bash
npm run fuzz -- rate-limit-circuit evidence-ledger diff-index
```

Tune runs, seeds, and replay:

```bash
FUZZ_RUNS=200 FUZZ_SEED=2026 npm run fuzz
```

When a target fails, Tear shrinks the input to a minimal counterexample, prints a `PBT_REPLAY=...` command, and saves the failure record under `/tmp/pr-agent-tear-failures/` so the repository working tree stays clean. Replay a saved failure with:

```bash
PBT_REPLAY=<token> npm run fuzz -- <target>
```

You can also pass `FUZZ_REPLAY=<token>` as an alias for `PBT_REPLAY`.

## Visual statecharts

Generated Mermaid statecharts for the core protocol state machines live in [docs/statecharts.md](statecharts.md). Regenerate them after changing a Spock specification:

```bash
npm run gen:statecharts
```

`npm run check:spock` fails if `docs/statecharts.md` drifts from `spec/*.spock`.

## Keeping specs and code aligned

When a protocol changes, update the matching `spec/*.spock` file, code anchors in `scripts/spock/check.mjs`, generated [docs/statecharts.md](statecharts.md), and fuzz target in `fuzz/targets/` in the same change. A counterexample is a finding about the code or its contract; never weaken an invariant to make a check pass.
