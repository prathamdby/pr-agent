# Executable oracles

An oracle calls production code and compares its public results with an independent model of a promised behavior. For durability changes, include what a retry, cancellation, or lease handoff sees at each affected checkpoint. Run the oracle against unchanged production before fixing a reproduced defect.

## Run

```sh
npm run lint:oracles
npm run typecheck
npm run check:oracles
npm run check:oracles:mutants
npm run test:oracles -- --source src/agentWork/prActorLease.ts,src/agentWork/publishOnce.ts,src/agentWork/leasedExecution.ts,src/agentWork/operationIntentRepository.ts,src/github/prSurfaceMutation.ts --seed 725443
```

`npm run test:oracles` is the manual gap report, and it needs `--source`. It runs the isolated Vitest config, then mutates copies of the selected source. Read the baseline before the mutation results. A zero exit means the report completed, not that the baseline passed or every mutant was killed. Follow the replay command for a failing law. Use `--sample` to iterate, then rerun without that flag to get complete results for the selected source. Use `--out` with a unique directory outside the repository to retain the report.

## Gate tiers

`npm run check:oracles` is the fast deterministic baseline, and it runs inside `npm run check` through `check:guards` and in the CI `check` job. Every `oracles/**/*.oracle.ts` file must appear in the Vitest report with at least one passing test, zero failures, and zero skipped tests. It does not run the authored controls.

`npm run check:oracles:mutants` adds the versioned authored controls in `oracles/mutants/`. It fails on a surviving control, a nondeterministic oracle test, an oracle baseline that failed with no control active, or an oracle file whose owned sources have no control. The CI job `oracles-mutants` runs it with a 20-minute timeout, and it costs roughly two minutes locally.

The baseline gate requires every oracle file to be selected. It does not replace a full automatic mutation report, and a completed report can still contain failures or gaps.

## Oracles

Each file owns one boundary. The law block in the file names its authority, required states, and limits.

- `publishOnceLease`: one current lease holder per resource and work type, a handoff that only raises the epoch, and at most one transport per logical effect with a durable armed intent. A retained terminal unknown blocks only its exact operation key, and a pre-transport refusal leaves its intent retryable.
- `workItemLifecycle`: a transition changes a row only when every selector, source state, cancellation condition, and lease condition matches, and an aged sweep spares a matching live job or applicable lease. The attempt budget, failure disposition, and escalation cap follow the plan.
- `verificationThreads`: a durable reload keeps only thread entries with their exact operation receipts, and verification publication is fresh only when the bound head equals the provider head.
- `reviewVerdict`: a replayed summary selects the same check and review event as the live close, standing changes only on complete opposite evidence, terminal repair never reopens a closed check, and one slash review keeps one follow-up child.
- `prHeadCiState`: only a newer accepted fact for its source identity advances a head's revision, an effective verification change bumps it once, and denied or retry-exhausted sources never vote to list.
- `askQuota`: admission reserves all three scopes or none, a normalized receipt replays without a second charge, and one terminal release drops outstanding work once even after late evidence.
- `webhookIntakeAndApprovals`: one delivery creates work at most once, a push is never approval for a fork, a signature authenticates the original bytes, and only real command positions and prose outside quotes and fences are admitted.
- `securityRedaction`: recognized credentials are replaced at every outbound, log, telemetry, and event boundary, a second pass changes nothing, and a safe sibling is never suppressed.
- `workspaceAndCodemodeSafety`: workspace reads and pages stay contained and bound to the reviewed head, output budgets never split a code point, one verification payload is final, Code Mode runs only declared capabilities, and a turn reserves one terminal submit with one repair.
- `triageWriteSafety`: triage edits, stages, and commits only authorized checkout files, replays only approved preview hunks, returns exact diff paths, and attributes a commit with one trailer.
- `descriptionMergeAndSanitize`: a merge replaces only agent-owned regions and is idempotent, a publish plan changes only reported fields, the size table sets body scale and map mode, and a visual passes only a complete supported Mermaid fence.
- `reviewDiffAndPlacement`: a cached diff licenses an inline comment only on visible right-side lines, and placement keeps report order while spending the inline budget on distinct winning findings.
- `findingPipelineAndRecovery`: findings and recovered artifacts must still match the evidence, anchors, and identity of the run that will use them.
- `rateLimitAndConfig`: only proven nonacceptance permits a retry and line repair needs a numeric HTTP 422, three consecutive exhausted requests latch the circuit, and startup accepts only the documented feature modes.
- `reviewArtifactStore`: an artifact write is fenced by lease, execution epoch, active work item, and run identity; identical content is reused, a conflict fails, the per-work-item budget and prepared-decision reserve hold, and a read needs the full binding and dependency chain.

## Lease and publish

`oracles/publishOnceLease.oracle.ts` checks lease generations, publication replay, durable fences and cancellation at transport entry. Its SQL driver runs the checked-in migrations in an isolated PostgreSQL WASM instance. It supplies an exact expiry and controls the transport response with promises. The oracle does not claim multi-client lock or isolation coverage. Keep the dedicated Postgres integration suite for those guarantees.

The lease law allows one current holder per resource and work type. Release and cancellation do not reset the epoch. Reacquiring advances it, and an old generation cannot clear or write under the replacement. Each transport entry requires a durable armed intent. Same-item replay reuses its saved result rather than sending again. An unleased verdict close requires a terminal work item and cannot replace an accepted close.

## Changes

- Cite the law's authority and limits. Build a reference model without importing the production implementation it judges.
- Construct histories that reach each required state. Observe actual calls, errors, and durable state, not what the driver expected to happen.
- Add a calibration that rejects a plausible wrong answer. Preserve a reproducible baseline before fixing production, then rerun the same history.
- Add at least one authored control in `oracles/mutants/` for each new oracle file, and prefer an author who did not write the oracle. The mutants gate names an oracle file whose owned sources have no control.
- For a surviving mutant, identify the missing history, observation, or law. Keep setup failures and timeouts separate from law failures.

The oracle ESLint config uses the TypeScript compiler already bundled by Oracles to parse TypeScript, because the repository has no `typescript` dependency. Application and oracle type checking still use `tsrs`. The law comments exception applies only to `oracles/**/*.oracle.ts`.
