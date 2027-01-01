import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderStatechartsMarkdown } from "./render-statecharts.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const specDir = join(repoRoot, "spec");

function fail(message) {
  console.error(message);
  process.exit(1);
}

function readRepo(relPath) {
  return readFileSync(join(repoRoot, relPath), "utf8");
}

function sliceExport(source, startText) {
  const start = source.indexOf(startText);
  if (start < 0) return null;
  const next = source.slice(start + startText.length).search(/\nexport /);
  if (next < 0) return source.slice(start);
  return source.slice(start, start + startText.length + next);
}

function requireIncludes(label, text, snippet) {
  if (text == null || !text.includes(snippet)) {
    fail(`${label} no longer contains the text the model treats as one step:\n${snippet}`);
  }
}

function requireExcludes(label, text, snippet) {
  if (text == null || text.includes(snippet)) {
    fail(
      `${label} now contains ${JSON.stringify(snippet)}. The model is stale until that change is transcribed.`,
    );
  }
}

function requireSamePredicate(labelA, textA, labelB, textB, snippet) {
  const hasA = textA != null && textA.includes(snippet);
  const hasB = textB != null && textB.includes(snippet);
  if (hasA !== hasB) {
    fail(
      `${labelA} and ${labelB} must both contain ${JSON.stringify(snippet)}, or neither. Only one does.`,
    );
  }
  if (!hasA) {
    fail(`${labelA} and ${labelB} are missing ${JSON.stringify(snippet)}.`);
  }
}

function requireNormalizedClause(label, text, pattern, expected) {
  if (text == null) fail(`${label} is missing.`);
  const match = text.match(pattern);
  if (match == null) {
    fail(`${label} lost the clause the model treats as one step:\n${expected}`);
  }
  const normalized = match[0].replace(/\s+/g, " ").trim();
  if (normalized !== expected) {
    fail(`${label} clause is ${JSON.stringify(normalized)}, expected ${JSON.stringify(expected)}.`);
  }
}

function requirePinned(label, text, snippet, why) {
  if (text == null || !text.includes(snippet)) {
    fail(`${label} must keep ${JSON.stringify(snippet)}. ${why}`);
  }
}

function requireOrder(label, text, snippets) {
  if (text == null) fail(`${label} is missing.`);
  let from = 0;
  for (const snippet of snippets) {
    const at = text.indexOf(snippet, from);
    if (at < 0) {
      fail(`${label} lost the order the model uses. Missing:\n${snippet}`);
    }
    from = at + snippet.length;
  }
}

function checkSpecs() {
  if (!existsSync(specDir)) {
    fail("spec/ directory is missing.");
  }
  const specFiles = readdirSync(specDir)
    .filter((name) => name.endsWith(".spock"))
    .toSorted();
  if (specFiles.length === 0) {
    fail("spec/ contains no .spock files.");
  }
  const leaseSpec = readRepo("spec/pr_actor_lease.spock");
  for (const modelName of [
    "safety",
    "exactly_once",
    "supersede",
    "broken_fence",
    "bug_steal_live_lease",
    "recovery_and_history",
  ]) {
    if (!new RegExp(`^model ${modelName} \\{`, "m").test(leaseSpec)) {
      fail(
        `spec/pr_actor_lease.spock must declare model ${modelName}. Do not delete a model to keep this command green.`,
      );
    }
  }
  for (const invariant of [
    "State::one_holder",
    "State::at_most_one_send_per_work_item",
    "State::send_implies_intent",
    "State::no_stale_durable",
    "State::at_most_one_github_send",
    "State::monotonic_epoch",
    "State::not_superseded_before_expiry",
  ]) {
    requireIncludes("spec/pr_actor_lease.spock", leaseSpec, invariant);
  }
  requireIncludes(
    "spec/pr_actor_lease.spock",
    leaseSpec,
    "expect = invariant(State::no_stale_durable);",
  );
  const leaseProof = readRepo("spec/pr_actor_lease_proof.spock");
  requireIncludes("spec/pr_actor_lease_proof.spock", leaseProof, "inductive = [");
  requireIncludes("spec/pr_actor_lease_proof.spock", leaseProof, "State::no_stale_durable");
  requireIncludes(
    "spec/pr_actor_lease_proof.spock",
    leaseProof,
    "State::not_superseded_before_expiry",
  );

  for (const name of specFiles) {
    if (name.endsWith("_proof.spock")) continue;
    const rel = `spec/${name}`;
    const body = readRepo(rel);
    const models = [...body.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)].map((match) => ({
      name: match[1],
      hasExpect: /expect\s*=\s*invariant\(/.test(match[2]),
    }));
    if (!models.some((model) => !model.hasExpect)) {
      fail(
        `${rel} must declare at least one positive safety model without expect = invariant(...).`,
      );
    }
    if (!models.some((model) => model.hasExpect)) {
      fail(
        `${rel} must declare at least one negative expect = invariant(...) model proving its guard catches regressions.`,
      );
    }
  }
}

function checkAnchors() {
  const lease = readRepo("src/agentWork/prActorLease.ts");
  const acquire = sliceExport(lease, "export async function acquirePrActorLease");
  requireNormalizedClause(
    "acquirePrActorLease",
    acquire,
    /lease_epoch\s*=\s*l\.lease_epoch\s*\+\s*1/,
    "lease_epoch = l.lease_epoch + 1",
  );
  requireNormalizedClause(
    "acquirePrActorLease",
    acquire,
    /WHERE\s+l\.work_item_id[\s\S]*?(?=RETURNING)/i,
    "WHERE l.work_item_id IS NULL OR l.expires_at <= now()",
  );

  const renew = sliceExport(lease, "export async function renewPrActorLease");
  requireIncludes("renewPrActorLease", renew, "AND lease_epoch = $3");
  requireIncludes("renewPrActorLease", renew, "AND work_item_id = $5");
  const renewWhere = renew?.slice(renew.indexOf("WHERE resource_key"));
  requireIncludes("renewPrActorLease WHERE", renewWhere, "expires_at > now()");

  const clear = sliceExport(lease, "export async function releasePrActorLeaseHeldByWorkItems");
  requireIncludes("releasePrActorLeaseHeldByWorkItems", clear, "SET work_item_id = NULL");
  requireIncludes("releasePrActorLeaseHeldByWorkItems", clear, "AND p.epoch = l.lease_epoch");
  requireExcludes("releasePrActorLeaseHeldByWorkItems", clear, "lease_epoch + 1");

  const held = sliceExport(lease, "export async function isPrActorLeaseHeld");
  requireIncludes("isPrActorLeaseHeld", held, "AND lease_epoch = $2");
  requireIncludes("isPrActorLeaseHeld", held, "expires_at > now()");

  const execution = readRepo("src/agentWork/leasedExecution.ts");
  const boundary = sliceExport(execution, "function createLeaseMutationBoundary");
  requireOrder("createLeaseMutationBoundary", boundary, [
    "await assertPrActorLeaseHeld(params.pool, params.workItemId, params.leaseEpoch);",
    "mutationStarted = true;",
    "return mutate();",
  ]);
  const renewal = sliceExport(execution, "export function startLeaseRenewal");
  const errorCallback = renewal?.slice(renewal.indexOf("(error: unknown)"));
  requireIncludes("startLeaseRenewal", renewal, "onLost();");
  requireExcludes("startLeaseRenewal error callback", errorCallback, "onLost");

  const claim = sliceExport(execution, "export async function acquireAndClaimWorkItem");
  requireOrder("acquireAndClaimWorkItem", claim, [
    "await acquirePrActorLease(client,",
    "await claimWorkForExecution(client, params.core.id, acquisition.leaseEpoch)",
  ]);

  const surface = readRepo("src/github/prSurfaceMutation.ts");
  const run = surface.slice(surface.indexOf("const run = ("));
  requireOrder("withPrSurfaceMutationBoundary", run, [
    'throwIfAborted(boundary.signal, { message: "PR-surface mutation aborted" });',
    "await boundary.confirmLeaseHeld();",
    "return mutate();",
  ]);

  const publish = readRepo("src/agentWork/publishOnce.ts");
  const body = sliceExport(publish, "async function publishOnceBody");
  requireOrder("publishOnceBody", body, [
    "findInFlightMutatingIntent(",
    "recoverAfterMutatingWithoutResult(params, inFlight)",
    "[OPERATION_INTENT_MUTATING_KEY]: true,",
    "const result = await params.mutate();",
  ]);
  const intents = readRepo("src/agentWork/operationIntentRepository.ts");
  const persist = sliceExport(intents, "export async function persistOperationIntent");
  const merge = sliceExport(intents, "export async function mergeOperationIntentDetail");
  requireIncludes("persistOperationIntent", persist, "expires_at > now()");
  requireIncludes("mergeOperationIntentDetail", merge, "expires_at > now()");
  const reconcile = sliceExport(intents, "export async function reconcileOperationIntent");
  const record = sliceExport(publish, "async function recordPublishStep");
  requireSamePredicate(
    "reconcileOperationIntent",
    reconcile,
    "recordPublishStep",
    record,
    "expires_at > now()",
  );
  const lookup = sliceExport(intents, "export async function findInFlightMutatingIntent");
  const batch = sliceExport(publish, "export function deterministicInlineBatchId");
  const batchUsesWorkItem = batch != null && batch.includes("params.workItemId");
  const crossItem = lookup != null && lookup.includes("i.work_item_id <> $1");
  const requiresSameKey = lookup != null && lookup.includes("operation_key =") && !crossItem;
  if (batchUsesWorkItem && requiresSameKey) {
    fail(
      "deterministicInlineBatchId includes workItemId and the in-flight lookup requires the same operation_key.",
    );
  }
  if (!batchUsesWorkItem) {
    fail("deterministicInlineBatchId no longer includes the work item id.");
  }
  if (!crossItem) {
    fail(
      "findInFlightMutatingIntent does not recover another work item without operation_key equality.",
    );
  }
  const callerHoldsLiveLease =
    lookup != null &&
    lookup.includes("live.work_item_id = caller.id") &&
    lookup.includes("live.expires_at > now()");
  if (!callerHoldsLiveLease) {
    fail(
      "findInFlightMutatingIntent recovers another work item without the caller holding the live lease.",
    );
  }

  const migration = readRepo("migrations/016_agent_runtime_durability.sql");
  requireIncludes("operation_intents", migration, "UNIQUE (work_item_id, operation_key)");

  const summary = readRepo("src/review/publish/publishSummaryOnly.ts");
  requireOrder("publishSummaryOnly", summary, [
    "operationIntentMarker(",
    "coordination.workItemId,",
  ]);
  const reviewPublish = readRepo("src/github/reviewPublish.ts");
  requireExcludes("src/github/reviewPublish.ts", reviewPublish, "signal");

  const progressPublish = readRepo("src/review/publish/reviewPublish.ts");
  const prepareRevision = sliceExport(
    progressPublish,
    "async function prepareSummaryCommentAtRevision",
  );
  requireIncludes(
    "prepareSummaryCommentAtRevision",
    prepareRevision,
    "if (currentComment && bodyRevisionForRun >= params.progressRevision)",
  );
  requireIncludes(
    "prepareSummaryCommentAtRevision",
    prepareRevision,
    "if (storedRevisionForRun > params.progressRevision)",
  );
  const summaryComment = sliceExport(progressPublish, "export function createReviewSummaryComment");
  requireIncludes("createReviewSummaryComment", summaryComment, "write(params, 7)");
  const orchestrator = readRepo("src/review/orchestrator/orchestratorRun.ts");
  const nextRevision = sliceExport(orchestrator, "function nextProgressRevision");
  requireOrder("nextProgressRevision", nextRevision, [
    "if (revision <= 2) return 3;",
    "if (revision === 3) return 4;",
    "if (revision === 4) return 5;",
    "return 6;",
  ]);
  requireIncludes(
    "orchestrator terminal revision",
    orchestrator,
    'stopped.reason === "host_abort" ? nextProgressRevision(state.progressRevision) : 7',
  );
  requireIncludes(
    "REVIEW_SUMMARY_SENTINEL",
    readRepo("src/settings/reviewConstants.ts"),
    'export const REVIEW_SUMMARY_SENTINEL = "## PR Agent Review"',
  );

  const circuit = readRepo("src/github/rateLimitCircuit.ts");
  const createCircuit = sliceExport(circuit, "export function createRateLimitCircuit");
  requireOrder("hydrateOpenFromShared", createCircuit, [
    "if (open && openUntilMs == null) return;",
    "Math.max(openUntilMs, untilMs)",
  ]);

  const ledger = readRepo("src/review/evidenceLedger.ts");
  const segs = sliceExport(ledger, "export function segmentsExcluding");
  requireOrder("segmentsExcluding", segs, [
    "if (startLine > endLine) return [];",
    "if (!excluded || excluded.length === 0)",
  ]);

  const artifactRepo = readRepo("src/agentWork/workOutputArtifactRepository.ts");
  const saveArtifact = sliceExport(artifactRepo, "export async function saveWorkOutputArtifact");
  requireIncludes("saveWorkOutputArtifact", saveArtifact, "fencedWrite(");
  requireIncludes(
    "saveWorkOutputArtifact",
    saveArtifact,
    "work_output_artifacts.lease_epoch <= EXCLUDED.lease_epoch",
  );
  const getArtifact = sliceExport(artifactRepo, "export async function getWorkOutputArtifact");
  requireIncludes("getWorkOutputArtifact", getArtifact, "assertPrActorLeaseHeld(");
  requireIncludes("getWorkOutputArtifact", getArtifact, "mapped.leaseEpoch > leaseEpoch");

  const saveThenPublish = readRepo("src/agentWork/saveThenPublish.ts");
  const decodeArtifact = sliceExport(saveThenPublish, "function decodeValidatedArtifact");
  requireIncludes(
    "decodeValidatedArtifact",
    decodeArtifact,
    "if (row.headSha !== headSha || row.inputFingerprint !== inputFingerprint)",
  );
  const runStp = sliceExport(saveThenPublish, "export async function runSaveThenPublish");
  requireOrder("runSaveThenPublish", runStp, [
    "loadValidatedWorkOutputArtifact(",
    "params.produce()",
    "store.saveWorkOutputArtifact(",
    "params.publish(",
    "cleanupWorkOutputArtifactBestEffort(",
  ]);

  const kernelSrc = readRepo("src/agentWork/executorKernel.ts");
  const runKernel = sliceExport(kernelSrc, "export async function runPhasedExecutor");
  requireOrder("runPhasedExecutor", runKernel, [
    "artifactStore.getWorkOutputArtifact(",
    "decodeCanonicalArtifact(",
    "params.produce()",
    "lockLease(client, params.workItemId, params.fence.epoch)",
    "artifactStore.saveWorkOutputArtifact(",
    "verdictStore.upsertVerdictProjection(",
    "artifactStore.incrementWorkOutputArtifactAttempt(",
    "params.project(",
    "cleanupWorkOutputArtifactBestEffort(",
  ]);
  const verdictRepoSrc = readRepo("src/agentWork/verdictProjectionRepository.ts");
  const upsertVerdict = sliceExport(
    verdictRepoSrc,
    "export async function upsertVerdictProjection",
  );
  requireIncludes("upsertVerdictProjection", upsertVerdict, "fencedWrite(");
  requireIncludes(
    "upsertVerdictProjection",
    upsertVerdict,
    "verdict_projections.lease_epoch <= EXCLUDED.lease_epoch",
  );

  const ci = readRepo("src/review/ci.ts");
  const classify = sliceExport(ci, "export function classifySnapshot");
  requireOrder("classifySnapshot", classify, [
    'if (facts.length === 0) return "none";',
    'if (facts.some(isCheckFactFailing)) return "failing";',
    'if (facts.some(isCheckFactPending)) return "pending";',
    'return "passing";',
  ]);
  const coerce = sliceExport(ci, "export function coerceRollupForIncompleteListing");
  requireIncludes(
    "coerceRollupForIncompleteListing",
    coerce,
    'if (checkRunsComplete === false && (rollup === "none" || rollup === "passing"))',
  );

  const lifecycle = readRepo("src/review/findingLifecycle.ts");
  const reconcileObs = sliceExport(lifecycle, "export function reconcileObservation");
  requireOrder("reconcileObservation", reconcileObs, [
    'const complete = inventory.completeness === "complete";',
    'if (!complete) return { outcome: { kind: "summary_only", id, reason: "inventory_incomplete" } };',
  ]);

  const verdict = readRepo("src/agentWork/reviewVerdict.ts");
  const closeCov = sliceExport(verdict, "export function closeOutcomeForCoverage");
  requireIncludes(
    "closeOutcomeForCoverage",
    closeCov,
    'coverage == null || coverage.kind === "none"',
  );
  requireIncludes("closeOutcomeForCoverage", closeCov, 'coverage.kind === "partial"');
  const receiptCheck = sliceExport(verdict, "export function receiptBackedVerificationCheck");
  requireOrder("receiptBackedVerificationCheck", receiptCheck, [
    "!isTrustedResolvedThread(finding, resolutionDeniedRootCommentIds)",
    'if (blockingCount === 0 && inventory.completeness !== "complete") {',
    'return { conclusion: "neutral", blockingCount: 0 };',
  ]);
  const refreshVerdict = sliceExport(
    verdict,
    "export async function refreshReviewVerdictAfterVerification",
  );
  requireOrder("refreshReviewVerdictAfterVerification", refreshVerdict, [
    "getLatestReviewVerdictState(pool, resourceKey, params.headSha)",
    "zeroTrustVerdictAuthority.decideStrict(",
    'if (conclusion === "success" && authorityDecision.verdict !== "approve")',
  ]);

  const quota = readRepo("src/agentWork/askQuota.ts");
  const admit = sliceExport(quota, "export async function admitAsk");
  requireOrder("admitAsk", admit, [
    "pg_advisory_xact_lock",
    "lockAndRefillBucket",
    "UPDATE ask_quota_buckets",
  ]);

  const viewCache = readRepo("src/prWorkspace/localPrWorkspace.ts");
  const withView = sliceExport(viewCache, "export async function withPrRepositoryView");
  requireOrder("withPrRepositoryView", withView, [
    "entry.refcount += 1;",
    "current.refcount -= 1;",
    "if (current.refcount > 0) return;",
  ]);

  const intakeRepo = readRepo("src/agentWork/intake/workItemRepository.ts");
  const approve = sliceExport(intakeRepo, "export async function approveAwaiting");
  requireIncludes("approveAwaiting", approve, "AND head_sha = $3");

  const workState = readRepo("src/agentWork/workItemStateRepository.ts");
  requireIncludes("workItemStateRepository", workState, "UPDATE agent_work_items AS w");
  requireIncludes("workItemStateRepository", workState, "w.cancel_requested_at IS NULL");

  const verifLedger = readRepo("src/agentWork/verificationThreadLedger.ts");
  requireIncludes(
    "verificationHeadFreshness",
    sliceExport(verifLedger, "export function verificationHeadFreshness"),
    "boundHeadSha === latestHeadSha",
  );
  requireIncludes(
    "STALE_VERIFICATION_RESULT",
    sliceExport(verifLedger, "export const STALE_VERIFICATION_RESULT"),
    '"stale_head"',
  );

  const pubVerif = readRepo("src/agent/verification/publishVerification.ts");
  requireOrder(
    "publishVerification",
    sliceExport(pubVerif, "export async function publishVerification"),
    [
      "appendRootResolutionReceipt(",
      "resolveThreadOrDegrade(",
      "resolutionDeniedRootCommentIds.add(verdict.threadRootCommentId);",
      "unresolveInlineReviewThread(resolution.threadNodeId)",
    ],
  );

  const delivery = readRepo("src/agentWork/intake/delivery.ts");
  const deliveryTx = sliceExport(delivery, "export class DeliveryTx");
  requireOrder("DeliveryTx.insert", deliveryTx, [
    "INSERT INTO webhook_events",
    "ON CONFLICT (dedupe_key) DO NOTHING RETURNING id",
    "INSERT INTO webhook_event_replays",
    "DELETE FROM webhook_events WHERE id = $1",
    'recordDup(bodyDedupeKey, "body_replay")',
  ]);
  const runDeliverySrc = sliceExport(delivery, "export async function runDelivery");
  requireOrder("runDelivery verification_reply", runDeliverySrc, [
    'case "verification_reply":',
    'acquireAutoWorkIntakeLock(client, { kind: "verification", resourceKey })',
    "coalesceQueuedVerificationWorkItem(",
    "countRecentAutoReplyVerifications(",
    "VERIFICATION_AUTO_REPLY_MAX_PER_WINDOW",
    "createVerificationWorkItem(",
  ]);

  const parseGh = readRepo("src/webhook/parseGithubPayload.ts");
  requireIncludes(
    "verifyGithubWebhookSignature",
    sliceExport(parseGh, "export function verifyGithubWebhookSignature"),
    "crypto.timingSafeEqual(",
  );

  requirePinned(
    "spec/rate_limit_circuit.spock",
    readRepo("spec/rate_limit_circuit.spock"),
    "const THRESHOLD = 3;",
    "The bounded circuit model copies RATE_LIMIT_CIRCUIT_THRESHOLD.",
  );
  requirePinned(
    "RATE_LIMIT_CIRCUIT_THRESHOLD",
    readRepo("src/github/rateLimitCircuit.ts"),
    "export const RATE_LIMIT_CIRCUIT_THRESHOLD = 3;",
    "The bounded circuit model copies this value.",
  );
  requirePinned(
    "spec/verification_engine.spock",
    readRepo("spec/verification_engine.spock"),
    "const MAX_AUTO_REPLIES = 2;",
    "Finite-model bound. The counter type is 0..=4. This is not a copy of VERIFICATION_AUTO_REPLY_MAX_PER_WINDOW.",
  );
  requirePinned(
    "spec/verification_engine.spock",
    readRepo("spec/verification_engine.spock"),
    "recent_auto_triggers: 0..=4,",
    "Finite-model counter. Do not widen it to match the production window.",
  );
  requirePinned(
    "VERIFICATION_AUTO_REPLY_MAX_PER_WINDOW",
    readRepo("src/settings/constants.ts"),
    "export const VERIFICATION_AUTO_REPLY_MAX_PER_WINDOW = 6;",
    "Production auto-reply window. The spec bound stays 2 because its counter type maxes at 4.",
  );
}

function resolveSpockBin() {
  const localBin = join(
    repoRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "spock.cmd" : "spock",
  );
  if (existsSync(localBin)) return localBin;
  return "spock";
}

function runSpock(bin, args, label) {
  const result = spawnSync(bin, args, {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (result.error || result.status !== 0) {
    if (output.length > 0) console.error(output);
    if (result.error) console.error(result.error.message);
    fail(`spock ${label} failed (exit ${result.status ?? "error"}).`);
  }
  return output;
}

function checkStatecharts() {
  const docPath = join(repoRoot, "docs", "statecharts.md");
  if (!existsSync(docPath)) {
    fail("docs/statecharts.md is missing. Run: npm run gen:statecharts");
  }
  const expected = renderStatechartsMarkdown(repoRoot);
  const actual = readFileSync(docPath, "utf8");
  if (actual !== expected) {
    fail("docs/statecharts.md is out of sync with spec/*.spock. Run: npm run gen:statecharts");
  }
}

checkSpecs();
checkAnchors();
checkStatecharts();

const spockBin = resolveSpockBin();
runSpock(spockBin, ["fmt", "--check", "spec"], "fmt --check");
const checkOutput = runSpock(spockBin, ["check", "spec", "--quiet"], "check");
if (checkOutput.length > 0) {
  console.log(checkOutput);
}
console.log("Anchors match, and all Spock formal verification models passed.");
