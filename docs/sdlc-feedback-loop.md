# SDLC feedback loop and meta-loop

This page defines the minimal end-to-end feedback loop for triaging bugs and the meta-loop that turns recurring agent failures into permanent codebase upgrades.

## Triage-to-evidence loop

Use this loop for bug reports, production anomalies, and recurring review regressions:

1. **Ingest and localize**: map the report to its runtime surface in [docs/runtime-surfaces.md](runtime-surfaces.md) and its subsystem entry point in [docs/feature-map.md](feature-map.md).
2. **Reproduce before editing**:
   - Webhook and HTTP boundary issues: exercise the local server via [docs/local-stack.md](local-stack.md) or `npm run test:integration`.
   - Durable queue, lease, or publish protocol bugs: reproduce with a shrinking counterexample in `npm run fuzz -- <target>` or a Spock model in `spec/`.
   - Full stack verification: run `npm run verify` against the local Postgres harness.
3. **Fix and lock the invariant**: fix the root cause (never widen an allowlist or suppress a lint rule), add a regression test or fuzz property that fails without the fix, and run `npm run check`.
4. **Check post-release signals**: confirm webhook intake, queue completion, and verification outcomes stay healthy using the queries in [docs/agent-work-ops.md](agent-work-ops.md) and [docs/operations.md](operations.md).

## Meta-loop: upgrading the codebase from recurring failures

Run the mechanical meta-loop audit weekly or after any recurring failure class:

```bash
npm run audit:sdlc -- --days 30
```

Pass `--json` for machine-readable output. The audit inspects four signals and maps each one to a permanent improvement:

1. **Recurring `fix:` / `revert` hotspots** without `spec/*.spock` or `fuzz/targets/*.ts` coverage -> add a Spock state machine or Tear fuzz target and anchor it in `scripts/spock/check.mjs`.
2. **Guard allowlist drift** (`scripts/guards/*.json`) -> delete dead allowlist entries and remove legacy bad examples so agents stop copying them.
3. **Non-zero baseline ceilings** (`scripts/baselines/*.json`) -> fix debt and ratchet baselines down rather than leaving slack.
4. **Broad or uncited `.pr-agent/*.mdc` rules** -> promote mechanical invariants up the pyramid into types, `.oxlintrc.json`, `scripts/check-domain-guards.mjs`, or `test/architectureRules.test.ts`, then delete the prose rule per `skills/authoring-pr-agent-rules/SKILL.md`.
