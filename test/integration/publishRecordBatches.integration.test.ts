import { fenceForEpoch, isUnfencedSurface } from "../../src/agentWork/writeFence.ts";
import { createDurableRuntime } from "../../src/agentWork/durableJob.ts";
import { createWorkDefinitions } from "../../src/agentWork/worker.ts";
import { openInstallationSurface } from "../../src/agentWork/installationSurface.ts";
import type { PrSurfaceMutation } from "../../src/github/prSurface.ts";
import {
  createPublishContext,
  publishStepSpecs,
  postgresPublishRecords,
  postgresPublishStore,
} from "../../src/agentWork/publishOnce.ts";
import * as askRunModule from "../../src/agent/ask/askRun.ts";
import * as descriptionRunModule from "../../src/agent/description/descriptionRun.ts";
import * as triageRenderModule from "../../src/agent/triage/triageRender.ts";
import * as triageRunModule from "../../src/agent/triage/triageRun.ts";
import * as verificationRunModule from "../../src/agent/verification/verificationRun.ts";
import * as writablePrCheckoutModule from "../../src/prWorkspace/writablePrCheckout.ts";
import { createDurableExecutionContext } from "../../src/agentWork/durableJob.ts";
import { createAskWorkExecution } from "../../src/agentWork/executors/askExecutor.ts";
import { createDescriptionWorkExecution } from "../../src/agentWork/executors/descriptionExecutor.ts";
import { createTriageWorkExecution } from "../../src/agentWork/executors/triageExecutor.ts";
import { createVerificationWorkExecution } from "../../src/agentWork/executors/verificationExecutor.ts";
import {
  productionInstallationSurface,
  saveGithubCapabilityObservation,
  type InstallationSurface,
} from "../../src/agentWork/installationSurface.ts";
import { reconcileStrandedVerdictProjections } from "../../src/agentWork/workerHealth.ts";
import {
  runSaveThenPublish,
  workOutputInputFingerprint,
} from "../../src/agentWork/saveThenPublish.ts";
import type { WorkType } from "../../src/agentWork/types.ts";
import { canonicalInputFingerprint } from "../../src/agentWork/canonicalArtifact.ts";
import { runPhasedExecutor } from "../../src/agentWork/executorKernel.ts";
import { getLatestReviewVerdictState } from "../../src/agentWork/publishRecordRepository.ts";
import {
  getVerdictProjection,
  getVerdictProjectionForRecovery,
  listStrandedPendingVerdictProjections,
  postgresVerdictProjectionStore,
  upsertVerdictProjection,
} from "../../src/agentWork/verdictProjectionRepository.ts";
import {
  buildVerificationVerdictProjectionPayload,
  recoverStrandedVerdictProjections,
} from "../../src/agentWork/verdictProjector.ts";
import {
  getWorkOutputArtifact,
  saveWorkOutputArtifact,
} from "../../src/agentWork/workOutputArtifactRepository.ts";
import { renderFindingMarker, type FindingId } from "../../src/review/findingMarker.ts";
import {
  legacyReviewSummaryArtifactInputFingerprint,
  reviewSummaryArtifactInputFingerprint,
} from "../../src/review/publish/reviewSummaryArtifact.ts";
import { createFindingLedger } from "../../src/review/orchestrator/orchestratorTypes.ts";
import * as orchestratorRunModule from "../../src/review/orchestrator/orchestratorRun.ts";
import { reviewPayloadFromFindings } from "../../src/review/reviewSchema.ts";
import {
  makeAskWorkItem,
  makeDescriptionWorkItem,
  makeReviewWorkItem,
  makeTriageWorkItem,
  makeVerificationWorkItem,
} from "../helpers/agentWorkItems.ts";
import { makeDurableJobMetadata, mockWorkClaim } from "../helpers/executorDurableHarness.ts";
import { mockLocalPrWorkspace } from "../helpers/mockWorkspace.ts";
import { createFakePublishRecords, createFakePublishStore } from "../helpers/fakePublishStore.ts";
import { isRecord } from "../../src/util/typeGuards.ts";
import { randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { PgBoss, type JobWithMetadata } from "pg-boss";
import * as intentRepository from "../../src/agentWork/operationIntentRepository.ts";
import * as publishRecordRepository from "../../src/agentWork/publishRecordRepository.ts";
import * as durableJob from "../../src/agentWork/durableJob.ts";
import type { DurableJobSpec } from "../../src/agentWork/durableJob.ts";
import { acquirePrActorLease } from "../../src/agentWork/prActorLease.ts";
import {
  claimWorkForExecution,
  beginWorkAttempt,
  getWorkItem,
} from "../../src/agentWork/workItemStateRepository.ts";
import {
  loadReviewExecutorPublishContext,
  recordReviewCheckRun,
} from "../../src/agentWork/publishRecordRepository.ts";
import {
  escalationForAttempt,
  retryDispositionFor,
  type EscalationPlan,
} from "../../src/agentWork/retryPolicy.ts";
import { AppError } from "../../src/errors/appError.ts";
import type { ReviewJobData } from "../../src/agentWork/types.ts";
import { prResourceKey } from "../../src/agentWork/types.ts";
import {
  claimSummaryCommentCreation,
  ownVerdictCloseOperationKey,
} from "../../src/agentWork/publishRecordRepository.ts";
import { type PublishStep } from "../../src/agentWork/publishOnce.ts";
import { publishVerification } from "../../src/agent/verification/publishVerification.ts";
import {
  loadVerificationThreadLedger,
  saveVerificationThreadLedger,
} from "../../src/agentWork/verificationThreadLedger.ts";
import { legacyFindingId } from "../../src/review/findingMarker.ts";
import { WORKER_CONSUMER_QUEUES, WORKER_DLQ_QUEUES } from "../../src/agentWork/workerHealth.ts";
import * as analytics from "../../src/analytics/index.ts";
import * as evlog from "../../src/evlog.ts";
import {
  captureCiStateChanged,
  recordWorkCompleted,
  captureWebhookReceived,
  captureWorkRetried,
} from "../../src/analytics/workCompleted.ts";
import * as appAuth from "../../src/github/appAuth.ts";
import * as surfaceFactory from "../../src/github/prSurface.ts";
import { withPrSurfaceMutationBoundary } from "../../src/github/prSurfaceMutation.ts";
import {
  recoverMarkedConversationReply,
  recoverPrSurfaceMutation,
} from "../../src/github/prSurfaceMutation.ts";
import { findReviewCheckRunByName } from "../../src/github/reviewPublish.ts";
import { CHECK_RUNS_MAX_PAGES, CHECK_RUNS_PAGE_SIZE } from "../../src/settings/index.ts";
import { REVIEW_SUMMARY_SENTINEL } from "../../src/review/reviewSchema.ts";
import { initialProgressTickState } from "../../src/review/run/reviewRender.ts";
import {
  parseProgressRevisionState,
  withProgressRevisionComment,
} from "../../src/review/run/reviewRender.ts";
import { createReviewWorkExecution } from "../../src/agentWork/executors/reviewExecutor.ts";
import { tickProgressComment } from "../../src/review/orchestrator/orchestratorRun.ts";
import {
  renderReviewPointerLensMarker,
  renderStaleReviewMetadataComment,
} from "../../src/review/run/reviewRender.ts";
import {
  renderCiRollupMarker,
  renderCiActionPhrase,
  renderCiSummaryCell,
} from "../../src/review/ci.ts";
import { wrapDescriptionAgentBlock } from "../../src/agent/description/descriptionRender.ts";
import { makeTestConfig } from "../helpers/config.ts";
import {
  runInOperationIntentFrame,
  publishOnce,
  operationIntentMarker,
  askReplyOperationKey,
  askFailureReplyOperationKey,
  descriptionPrBodyOperationKey,
  deterministicInlineBatchId,
  reviewInlineBatchOperationKey,
  reviewSummaryOperationKey,
  triagePushOperationKey,
  triageThreadOperationKey,
  triageReportOperationKey,
  triagePreviewOperationKey,
  verificationThreadOperationKey,
  reviewCheckOperationKey,
  reviewCommitStatusOperationKey,
  reviewLabelsOperationKey,
} from "../../src/agentWork/publishOnce.ts";
import { createFakePrSurface } from "../helpers/fakePrSurface.ts";
import { runMigrations } from "../../src/db/migrations.ts";
import { hasDatabase, integrationPool } from "./db.ts";
import { publishTriage, recoverTriagePublication } from "../../src/agent/triage/publishTriage.ts";
import {
  createEvidenceLedger,
  recordDeliveredFileRead,
  revalidateEvidenceDescriptors,
} from "../../src/review/evidenceLedger.ts";

describe("review artifact evidence descriptors", () => {
  it("revalidates fresh governed reads rather than replaying response hashes as range hashes", async () => {
    const original = createEvidenceLedger("head");
    recordDeliveredFileRead(original, {
      path: "./src/a.ts",
      headSha: "head",
      tool: "readWorkspaceFile",
      startLine: 10,
      endLine: 13,
      content: "one\r\ntwo\r\nclamped\r\nfour",
      clampedLines: [12],
    });
    expect(original.covers("src/a.ts", 10, 11)).toBe(true);
    expect(original.covers("src/a.ts", 12, 12)).toBe(false);
    const descriptors = original.snapshot().map((read) => read.descriptor);
    expect(descriptors).toEqual([
      expect.objectContaining({ version: 1, kind: "file_range", startLine: 10, endLine: 11 }),
      expect.objectContaining({ version: 1, kind: "file_range", startLine: 13, endLine: 13 }),
    ]);
    const fresh = createEvidenceLedger("head");
    const read = vi.fn(async (descriptor: { startLine: number; endLine: number }) => ({
      path: "src/a.ts",
      headSha: "head",
      tool: "readWorkspaceFile",
      startLine: descriptor.startLine,
      endLine: descriptor.endLine,
      content: descriptor.startLine === 10 ? "one\ntwo" : "four",
    }));
    expect(await revalidateEvidenceDescriptors(fresh, descriptors, read)).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(fresh.covers("src/a.ts", 10, 11)).toBe(true);
    expect(fresh.covers("src/a.ts", 12, 12)).toBe(false);
    const mismatch = createEvidenceLedger("head");
    expect(
      await revalidateEvidenceDescriptors(mismatch, descriptors, async (descriptor) => ({
        path: descriptor.path,
        headSha: "head",
        tool: "readWorkspaceFile",
        startLine: descriptor.startLine,
        endLine: descriptor.endLine,
        content: "different",
      })),
    ).toBe(false);
    expect(mismatch.snapshot()).toEqual([]);
    expect(
      await revalidateEvidenceDescriptors(
        mismatch,
        original.snapshot().map(({ descriptor: _descriptor, ...legacy }) => legacy),
        read,
      ),
    ).toBe(false);
    expect(mismatch.snapshot()).toEqual([]);
  });
});

describe.skipIf(!hasDatabase)("inline review publish batches (integration)", () => {
  beforeEach(() => {
    const permissions = {
      contents: "read",
      pull_requests: "write",
      issues: "write",
      checks: "write",
      statuses: "write",
      actions: "read",
    } as const;
    vi.spyOn(appAuth, "lookupRepositoryInstallation").mockResolvedValue({
      id: 42,
      app_id: 1,
      suspended_at: null,
      repository_selection: "all",
      permissions,
    });
    vi.spyOn(appAuth, "mintScopedInstallationAuth").mockImplementation(async (cfg, id) => {
      const auth = await appAuth.mintInstallationAuth(cfg, id);
      return {
        token: auth.token,
        expires_at: auth.expiresAt ?? new Date(Date.now() + 3_600_000).toISOString(),
        permissions,
      };
    });
  });
  let pool: Pool;

  beforeAll(async () => {
    pool = integrationPool();
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("recovers a SIGKILLed review in a separate process with exact receipts, a fresh session and idempotent publish recovery", async () => {
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const artifactDir = join(root, "verify-artifacts/review-reliability");
    await mkdir(artifactDir, { recursive: true });
    const scriptPath = join(artifactDir, "recovery-child.mjs");
    const sourceUrl = pathToFileURL(join(root, "src/")).href;
    const testUrl = pathToFileURL(join(root, "test/")).href;
    const sourceEntry = new URL("review/runReviewForWorkItem.ts", sourceUrl).href;
    await writeFile(
      scriptPath,
      `
import { Pool } from "pg";
import { readFile, writeFile } from "node:fs/promises";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const sourceUrl = ${JSON.stringify(sourceUrl)};
const testUrl = ${JSON.stringify(testUrl)};
const sourceEntry = ${JSON.stringify(sourceEntry)};
const loadSrc = (path) => import(new URL(path, sourceUrl));
const loadTest = (path) => import(new URL(path, testUrl));
const { runReviewForWorkItem } = await loadSrc("review/runReviewForWorkItem.ts");
const { createFakePrSurface } = await loadTest("helpers/fakePrSurface.ts");
const { createFeaturePiSession } = await loadSrc("agent/runtime/featureSession.ts");
const { createFakePiSession } = await loadTest("helpers/fakePiSession.ts");
const { createPinnedRepositoryReader } = await loadSrc("prWorkspace/repositoryReader.ts");
const { createCachedPrDiffIndex, ingestListPullRequestFilesResult } = await loadSrc("prWorkspace/reviewDiffIndex.ts");
const { buildReviewPreflightMetadataFromWorkspace } = await loadSrc("review/placement.ts");
const { acquirePrActorLease, releasePrActorLease, isPrActorLeaseHeld } = await loadSrc("agentWork/prActorLease.ts");
const { claimWorkForExecution, beginWorkAttempt, getWorkItem, shouldSkipWork } = await loadSrc("agentWork/workItemStateRepository.ts");
const { escalationForAttempt } = await loadSrc("agentWork/retryPolicy.ts");
const { publishOnce } = await loadSrc("agentWork/publishOnce.ts");
const { fenceForEpoch } = await loadSrc("agentWork/writeFence.ts");
const { withPrSurfaceMutationBoundary } = await loadSrc("github/prSurfaceMutation.ts");
const { reviewPayloadFromFindings } = await loadSrc("review/reviewSchema.ts");
const { candidateFindingId } = await loadSrc("review/orchestrator/orchestratorTools.ts");
const { AppError } = await loadSrc("errors/appError.ts");
const { initEvlog } = await loadSrc("evlog.ts");
initEvlog("error", { silent: true, suppressDrainWarning: true });
Math.random = () => 0;
const [dir, stage] = process.argv.slice(2);
const input = JSON.parse(await readFile(join(dir, "input.json"), "utf8"));
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let effects = { inlineCalls: 0, batches: [], comments: [], upserts: [] };
try { effects = JSON.parse(await readFile(join(dir, "remote.json"), "utf8")); } catch (error) { if (error.code !== "ENOENT") throw error; }
const persistEffects = () => writeFile(join(dir, "remote.json"), JSON.stringify(effects, null, 2));
const key = { resourceKey: input.resourceKey, workType: "review" };
const lease = await acquirePrActorLease(pool, { ...key, workItemId: input.id, holderId: "proof-" + process.pid, ttlSeconds: 60 });
if (!lease.acquired) throw new Error("proof lease unavailable");
let claim = await claimWorkForExecution(pool, input.id, lease.leaseEpoch);
const item = await getWorkItem(pool, input.id);
const raw = createFakePrSurface({ owner: item.owner, repo: item.repo, prNumber: 1 }, { headSha: input.head });
raw.controls.setPullRequestReviews(effects.batches);
raw.controls.setReviewComments(effects.comments);
raw.controls.setProgressComment("## PR Agent Review", effects.upserts.at(-1) ?? "Queued", 99);
const originalUpsert = raw.surface.upsertProgressComment.bind(raw.surface);
raw.surface.upsertProgressComment = async (...args) => {
  const result = await originalUpsert(...args);
  effects.upserts.push(args[0]);
  await persistEffects();
  if (stage === "summary-crash" && args[0].includes("Mergeability")) {
    process.send?.({ kind: "boundary", pid: process.pid, leaseEpoch: lease.leaseEpoch, step: "summary", sourceEntry });
    await new Promise(() => {});
  }
  return result;
};
raw.surface.publishThreadBatch = async (review) => {
  const incremental = (review.comments ?? []).length > 0;
  if (incremental) effects.inlineCalls += 1;
  const id = 700 + effects.batches.length + 1;
  const state = review.event === "APPROVE" ? "APPROVED" : review.event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED";
  effects.batches.push({ id, userId: 1, authorLogin: "pr-agent[bot]", body: review.body,
    commitId: review.commitId, htmlUrl: "https://github.com/" + item.owner + "/" + item.repo + "/pull/1#pullrequestreview-" + id, state });
  for (const [index, comment] of (review.comments ?? []).entries()) effects.comments.push({
    id: id * 10 + index, inReplyToId: null, pullRequestReviewId: id, userId: 1,
    authorLogin: "pr-agent[bot]", body: comment.body, path: comment.path, line: comment.line,
    originalLine: comment.line, htmlUrl: "https://github.com/" + item.owner + "/" + item.repo + "/pull/1#discussion_r" + (id * 10 + index),
  });
  await persistEffects();
  raw.controls.setPullRequestReviews(effects.batches);
  raw.controls.setReviewComments(effects.comments);
  if (stage === "crash" && incremental) {
    process.send?.({ kind: "boundary", pid: process.pid, leaseEpoch: lease.leaseEpoch, sourceEntry });
    await new Promise(() => {});
  }
  return { reviewId: id, reviewUrl: effects.batches.at(-1).htmlUrl };
};
const signal = new AbortController().signal;
const surface = withPrSurfaceMutationBoundary(raw.surface, {
  signal,
  confirmLeaseHeld: () => Promise.resolve(),
  run: async (mutation, mutate) => {
    if (!(await isPrActorLeaseHeld(pool, item.id, lease.leaseEpoch)) || await shouldSkipWork(pool, item))
      throw new AppError({ domain: "agent_work", kind: "execution_aborted", message: "proof execution fenced" });
    return publishOnce({
      fence: fenceForEpoch(lease.leaseEpoch),
      ...mutation,
      client: pool,
      workItemId: item.id,
      leaseEpoch: lease.leaseEpoch,
      mutate,
    });
  },
});
const finding = (source) => ({
  suggestedSeverity: source === "correctness" ? "P1" : "P2",
  severity: source === "correctness" ? "P1" : "P2",
  severityRationale: "Judgment kept the suggestion.",
  file: "src/a.ts",
  startLine: source === "correctness" ? 2 : 3, endLine: source === "correctness" ? 2 : 3,
  title: source === "correctness" ? "Null input dereference" : "Unhandled stale input",
  detail: source === "correctness" ? "A null request dereferences its missing value before validation." :
    "A stale request reaches the new branch and returns an invalid result.",
  fixPrompt: "Guard this input before returning the result.",
});
const createSession = (params) => createFeaturePiSession({
  ...params, eventSink: (event) => appendFileSync(join(dir, "sessions.jsonl"), JSON.stringify({
    pid: process.pid, sessionId: event.sessionId, generationId: event.generationId,
    kind: event.kind, role: event.role, phase: event.phase, specialist: event.specialistId, failureCode: event.failureCode,
  }) + "\\n"),
  createSession: (sessionParams) => createFakePiSession(sessionParams, async ({ prompt, opts }) => {
    if (sessionParams.role === "specialist") {
      const source = sessionParams.specialistId;
      await sessionParams.executors.readWorkspaceFile({ path: "src/a.ts", startLine: 1, maxLines: 3 });
      if (source === "quality") await new Promise((resolve) => setTimeout(resolve, 40));
      await sessionParams.executors.submit_findings_report(
        source === "correctness" || source === "quality" ?
          { status: "findings", findings: [finding(source)] } : { status: "no_findings", findings: [] });
    } else if (opts.phase === "recon") {
      await sessionParams.executors.submit_specialist_brief({
        prIntent: "Guard request inputs", architectureNotes: "One guarded request boundary", riskAreas: [],
        fileMap: "src/a.ts", specialistFocus: { correctness: "Trace null input", security: "Trace trust",
          quality: "Trace stale input", tests: "Trace regressions" },
      });
    } else if (opts.phase === "judgment") {
      const source = prompt.match(/Judge the (correctness|security|quality|tests) specialist/)[1];
      const row = finding(source);
      const candidateId = candidateFindingId({
        specialist: source,
        file: row.file,
        startLine: row.startLine,
        endLine: row.endLine,
        title: row.title,
      });
      const reported = source === "correctness" || source === "quality";
      await sessionParams.executors.publish_thread(
        reported
          ? {
              findings: [row],
              dispositions: [{ candidateId, verdict: "accepted", reason: "confirmed" }],
            }
          : { findings: [], dispositions: [] },
      );
    } else if (opts.phase === "synthesis") {
      await sessionParams.executors.publish_summary({ ...reviewPayloadFromFindings([]), size: "S" });
    }
    return { text: "Validated deterministic proof output", end: "completed" };
  }).session,
});
let admissions = 0;
let views = 0;
let admission;
const executionId = randomUUID();
const env = {
  job: { id: randomUUID(), data: { workItemId: item.id }, startedOn: new Date(), expireInSeconds: 120 },
  prSurface: surface, headSha: input.head, pullRequest: {
    title: "Guard request inputs", body: "Reject null and stale inputs", additions: 3, deletions: 0, changed_files: 1,
    head: { sha: input.head, repo: { full_name: item.owner + "/" + item.repo } },
    base: { sha: input.base, repo: { full_name: item.owner + "/" + item.repo } },
  },
  leaseEpoch: lease.leaseEpoch, signal,
  beginAttempt: () => admission ??= (async () => {
    admissions += 1;
    const result = await beginWorkAttempt(pool, item.id, lease.leaseEpoch, 4);
    if (result.kind !== "started") throw new AppError({ domain: "agent_work",
      kind: result.kind === "exhausted" ? "attempts_exhausted" : "admission_unavailable", message: "proof admission refused" });
    claim = { ...result.claim, resumed: claim.resumed };
    return claim;
  })(),
  get claim() { return claim; },
  get escalation() { return escalationForAttempt(claim.attemptCount, input.cfg); },
  durability: { pool, workItemId: item.id, installationId: 42, owner: item.owner, repo: item.repo,
    prNumber: 1, executionId, get attemptCount() { return claim.attemptCount; } },
  shouldAbortPublish: async () => await shouldSkipWork(pool, item) || !(await isPrActorLeaseHeld(pool, item.id, lease.leaseEpoch)),
  withAdmittedRepositoryView: async (_options, run) => {
    await env.beginAttempt();
    views += 1;
    const files = { files: [{ filename: "src/a.ts", status: "modified", additions: 3, deletions: 0,
      changes: 3, patch: "@@ -0,0 +1,3 @@\\n+export const handler = input => {\\n+  return input.value;\\n+};" }],
      headSha: input.head, truncated: false, omittedCountLowerBound: 0, totalChanges: 3 };
    const diffIndex = createCachedPrDiffIndex();
    ingestListPullRequestFilesResult(diffIndex, files);
    const changedFiles = [{ path: "src/a.ts", status: "modified" }];
    const pinned = createPinnedRepositoryReader({
      agentCwd: join(dir, "workspace"), privateGitDir: join(dir, "workspace/.git"), headSha: input.head,
      checkoutPaths: new Set(["src/a.ts"]), sortedCheckoutPaths: ["src/a.ts"], checkoutMode: "full",
      changedFiles, changedFileByPath: new Map([["src/a.ts", changedFiles[0]]]), diffIndex,
      stats: { truncated: false, totalChanges: 3, fileCount: 1 },
      patchByPath: new Map([["src/a.ts", files.files[0].patch]]), patchOmittedByCapPaths: new Set(), symbolIndex: null,
    });
    const workspace = { rootDir: join(dir, "workspace"), agentCwd: join(dir, "workspace"),
      privateGitDir: join(dir, "workspace/.git"), reader: pinned.reader, cleanup: async () => pinned.dispose(),
      policySnapshot: { kind: "absent", baseSha: input.base } };
    try { return await run({ workspace, agentCwd: workspace.agentCwd, preflight: buildReviewPreflightMetadataFromWorkspace(workspace) }); }
    finally { pinned.dispose(); }
  },
};
try {
  const result = await runReviewForWorkItem(item, env, {
    cfg: input.cfg, pool, boss: { send: async () => null, sendDebounced: async () => randomUUID() },
    getBotIdentity: async () => ({ userId: 1, login: "pr-agent[bot]" }), createSession,
  });
  process.send?.({ kind: "completed", result, pid: process.pid, executionId, admissions, views,
    attemptCount: claim.attemptCount, leaseEpoch: lease.leaseEpoch });
} catch (error) {
  process.send?.({ kind: "failed", code: error.code, message: error.message, reason: error.context?.reason,
    pid: process.pid, admissions, views });
} finally {
  await releasePrActorLease(pool, { ...key, leaseEpoch: lease.leaseEpoch });
  await pool.end();
  process.disconnect?.();
}
`,
    );
    const outcomes: Record<string, unknown>[] = [];
    const children = new Set<ReturnType<typeof fork>>();
    const cfg = makeTestConfig({
      review: { maxInlineComments: 1, maxThreadPublishCalls: 1 },
      agentEvents: { enabled: false },
      features: { reviewLabels: "off" },
    });
    const start = (dir: string, stage: string) => {
      const child = fork(scriptPath, [dir, stage], {
        cwd: root,
        silent: true,
        execArgv: ["--experimental-strip-types"],
      });
      children.add(child);
      let output = "";
      child.stdout?.on("data", (data: Buffer) => {
        output += data.toString();
      });
      child.stderr?.on("data", (data: Buffer) => {
        output += data.toString();
      });
      const message = new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`Proof child timeout: ${output}`));
        }, 30_000);
        child.on("message", (value: unknown) => {
          if (!isRecord(value)) return;
          clearTimeout(timer);
          resolve(value);
        });
        child.on("error", reject);
        child.on("exit", (code, signal) => {
          clearTimeout(timer);
          if (code !== 0 && signal !== "SIGKILL")
            reject(new Error(`Proof child exited ${code}: ${output}`));
        });
      });
      return { child, message, output: () => output };
    };
    const stop = (child: ReturnType<typeof fork>) =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        child.once("exit", () => resolve());
        child.kill("SIGKILL");
      });
    const fixtureIds: string[] = [];
    try {
      for (const { atCap, summaryCrash } of [
        { atCap: false, summaryCrash: false },
        { atCap: true, summaryCrash: false },
        { atCap: false, summaryCrash: true },
      ]) {
        const id = randomUUID();
        fixtureIds.push(id);
        const resourceKey = `crash-it/r-${id}#1`;
        const dir = join(artifactDir, id);
        await mkdir(join(dir, "workspace/src"), { recursive: true });
        await writeFile(
          join(dir, "workspace/src/a.ts"),
          "export const handler = input => {\n  return input.value;\n};\n",
        );
        await writeFile(
          join(dir, "input.json"),
          JSON.stringify({
            id,
            resourceKey,
            head: "a".repeat(40),
            base: "b".repeat(40),
            cfg,
          }),
        );
        await pool.query(
          `INSERT INTO agent_work_items
            (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens,
             resource_key, payload, attempt_count)
           VALUES ($1, 'review', 'slash', 'queued', 'crash-it', $2, 1, 42, $3, 'review', $4,
             '{"source":"slash","mode":"review"}', 1)`,
          [id, `r-${id}`, "a".repeat(40), resourceKey],
        );
        const initial = start(dir, summaryCrash ? "summary-crash" : "crash");
        const boundary = await initial.message;
        await writeFile(
          join(dir, "initial-outcome.json"),
          JSON.stringify({ boundary, output: initial.output() }, null, 2),
        );
        expect(boundary.kind).toBe("boundary");
        expect(boundary.sourceEntry).toBe(sourceEntry);
        await stop(initial.child);
        expect(initial.child.signalCode).toBe("SIGKILL");
        const artifactsBefore = await pool.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM review_run_artifacts WHERE work_item_id = $1",
          [id],
        );
        expect(Number(artifactsBefore.rows[0]?.count ?? 0)).toBe(0);
        const intentsBefore = await pool.query<{ mutation_kind: string; status: string }>(
          "SELECT mutation_kind, status FROM operation_intents WHERE work_item_id = $1 ORDER BY created_at",
          [id],
        );
        expect(
          intentsBefore.rows.some(
            (row) =>
              row.mutation_kind === "github.inline_review" &&
              row.status === (summaryCrash ? "reconciled" : "pending"),
          ),
        ).toBe(true);
        if (summaryCrash) {
          expect(
            intentsBefore.rows.some(
              (row) => row.mutation_kind === "github.summary_comment" && row.status === "pending",
            ),
          ).toBe(true);
        }
        await pool.query(
          "UPDATE pr_actor_leases SET expires_at = now() - interval '1 second' WHERE work_item_id = $1",
          [id],
        );
        if (atCap) {
          await pool.query(
            "UPDATE work_output_artifacts SET attempt_count = 4 WHERE work_item_id = $1 AND artifact_kind = 'review_summary'",
            [id],
          );
        }
        const resumed = start(dir, "resume");
        const resumedOutcome = await resumed.message;
        await new Promise<void>((resolve) => {
          if (resumed.child.exitCode !== null) resolve();
          else resumed.child.once("exit", () => resolve());
        });
        const remote = JSON.parse(await readFile(join(dir, "remote.json"), "utf8"));
        expect(remote.inlineCalls).toBe(1);
        await writeFile(
          join(dir, "resumed-outcome.json"),
          JSON.stringify({ resumedOutcome, output: resumed.output() }, null, 2),
        );
        expect(resumedOutcome.kind).toBe(atCap ? "failed" : "completed");
        expect(resumedOutcome.admissions).toBe(0);
        expect(resumedOutcome.views).toBe(0);
        if (atCap) {
          expect(resumedOutcome.code).toBe("agent_work.publication_attempts_exhausted");
        } else {
          expect(resumedOutcome.attemptCount).toBe(2);
          expect(resumedOutcome.leaseEpoch).not.toBe(boundary.leaseEpoch);
          const sessions = (await readFile(join(dir, "sessions.jsonl"), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          const newSessions = sessions.filter((event) => event.pid === resumedOutcome.pid);
          expect(newSessions).toHaveLength(0);
          expect(
            remote.upserts.filter((body: string) => body.includes("Mergeability")),
          ).toHaveLength(1);
          const publish = await loadReviewExecutorPublishContext(pool, id, resourceKey, "review");
          expect(publish.publishState.summaryPublished).toBe(true);
          expect(publish.publishState.inlineReviewIds).toHaveLength(1);
          await pool.query("UPDATE agent_work_items SET attempt_count = 4 WHERE id = $1", [id]);
          const receipt = start(dir, "receipt");
          const receiptOutcome = await receipt.message;
          await new Promise<void>((resolve) => {
            if (receipt.child.exitCode !== null) resolve();
            else receipt.child.once("exit", () => resolve());
          });
          await writeFile(
            join(dir, "receipt-outcome.json"),
            JSON.stringify({ receiptOutcome, output: receipt.output() }, null, 2),
          );
          expect(receiptOutcome.kind).toBe("completed");
          expect(receiptOutcome.admissions).toBe(0);
          expect(receiptOutcome.views).toBe(0);
          outcomes.push({
            boundary,
            resumedOutcome,
            receiptOutcome,
            id,
            independentSessionIds: [...new Set(newSessions.map((event) => event.sessionId))],
            inlineCalls: remote.inlineCalls,
            summaryCrash,
          });
        }
        if (atCap)
          outcomes.push({
            boundary,
            resumedOutcome,
            id,
            inlineCalls: remote.inlineCalls,
          });
      }
      await writeFile(
        join(artifactDir, "process-restart-proof.json"),
        JSON.stringify(
          {
            command:
              "DATABASE_URL=postgresql://pr_agent@127.0.0.1:32897/pr_agent_review_recovery_acceptance node_modules/.bin/vitest run -c vitest.integration.config.ts test/integration/publishRecordBatches.integration.test.ts -t SIGKILLed",
            signal: "SIGKILL",
            productionEntry: "runReviewForWorkItem",
            sourceEntry,
            runtime: "Node native TypeScript",
            outcomes,
          },
          null,
          2,
        ),
      );
    } finally {
      for (const child of children) await stop(child);
      for (const id of fixtureIds) {
        await pool.query(
          "DELETE FROM pr_actor_leases WHERE work_item_id = $1 OR resource_key = $2",
          [id, `crash-it/r-${id}#1`],
        );
        await pool.query("DELETE FROM agent_work_items WHERE id = $1", [id]);
      }
    }
  });

  it.each(["postgres", "fake"] as const)(
    "keeps completion scopes and batches through %s",
    async (adapter) => {
      const workItemId = randomUUID();
      const resourceKey = `integration/publish-owner-${randomUUID()}#1`;
      await pool.query(
        `INSERT INTO agent_work_items
         (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
       VALUES ($1, 'review', 'slash', 'running', 'o', 'r', 1, 42, 'abc1234', 'review', $2, '{"mode":"review","source":"slash"}')`,
        [workItemId, resourceKey],
      );
      try {
        const records =
          adapter === "postgres"
            ? postgresPublishRecords
            : createFakePublishRecords(publishStepSpecs);
        const ctx = createPublishContext(
          pool,
          {
            workItemId,
            resourceKey,
            reviewLens: "review",
            leaseEpoch: null,
          },
          records,
        );
        await expect(ctx.record({ step: "ask_reply", detail: {} })).rejects.toMatchObject({
          code: "agent_work.publish_lens_mismatch",
        });
        await expect(
          createPublishContext(
            pool,
            {
              workItemId,
              resourceKey,
              reviewLens: "ask",
              leaseEpoch: null,
            },
            records,
          ).record({ step: "summary_comment", detail: {} }),
        ).rejects.toMatchObject({ code: "agent_work.publish_lens_mismatch" });
        expect(await ctx.completed("inline_review")).toBeNull();
        await ctx.record({
          step: "inline_review",
          detail: { batchId: "first", findingIds: ["one"] },
        });
        await ctx.record({
          step: "inline_review",
          detail: { batchId: "second", findingIds: ["two"] },
        });
        await ctx.record({
          step: "inline_review",
          detail: { batchId: "first", findingIds: ["one"] },
        });
        expect(await ctx.completed("inline_review")).toEqual({
          batches: [
            { batchId: "first", findingIds: ["one"] },
            { batchId: "second", findingIds: ["two"] },
          ],
        });
        const snapshot = await ctx.completed("inline_review");
        if (Array.isArray(snapshot?.batches) && isRecord(snapshot.batches[0]))
          snapshot.batches[0].batchId = "modified read";
        expect(await ctx.completed("inline_review")).toMatchObject({
          batches: [{ batchId: "first" }, { batchId: "second" }],
        });
        const incoming = { nested: { saved: true } };
        await ctx.record({ step: "triage_push", detail: incoming });
        incoming.nested.saved = false;
        expect(await ctx.latest("triage_push")).toEqual({ nested: { saved: true } });
        expect(await ctx.withoutNewer("triage_push", "triage_report")).toEqual({
          nested: { saved: true },
        });
        await ctx.record({ step: "triage_report", detail: { reported: true } });
        expect(await ctx.withoutNewer("triage_push", "triage_report")).toBeNull();
        expect(
          await createPublishContext(
            pool,
            {
              workItemId: randomUUID(),
              resourceKey,
              reviewLens: "review",
            },
            records,
          ).completed("inline_review"),
        ).toBeNull();
        await ctx.record({ step: "progress_comment", detail: { revision: 0, stubPostedAtMs: 7 } });
        await ctx.record({ step: "progress_comment", detail: { revision: 1 } });
        expect(await ctx.completed("progress_comment")).toEqual({ revision: 1, stubPostedAtMs: 7 });
        const foreignId = randomUUID();
        await pool.query(
          `INSERT INTO agent_work_items
           (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
         VALUES ($1, 'ask', 'slash', 'running', 'o', 'r', 1, 42, 'abc1234', NULL, $2, '{}')`,
          [foreignId, resourceKey],
        );
        try {
          await expect(
            createPublishContext(
              pool,
              {
                workItemId: foreignId,
                resourceKey,
                reviewLens: "review",
                leaseEpoch: null,
              },
              records,
            ).record({ step: "progress_comment", detail: { revision: 2 } }),
          ).rejects.toMatchObject({ code: "agent_work.progress_comment_ownership_conflict" });
          const firstAsk = createPublishContext(
            pool,
            { workItemId, resourceKey, reviewLens: "ask", leaseEpoch: null },
            records,
          );
          const secondAsk = createPublishContext(
            pool,
            { workItemId: foreignId, resourceKey, reviewLens: "ask", leaseEpoch: null },
            records,
          );
          await firstAsk.record({ step: "ask_reply", detail: { reply: "first" } });
          await secondAsk.record({ step: "ask_reply", detail: { reply: "second" } });
          expect(await firstAsk.completed("ask_reply")).toEqual({ reply: "first" });
          expect(await secondAsk.completed("ask_reply")).toEqual({ reply: "second" });
        } finally {
          await pool.query("DELETE FROM agent_work_items WHERE id = $1", [foreignId]);
        }
        await acquirePrActorLease(pool, {
          resourceKey,
          workType: "review",
          workItemId,
          holderId: "m8-adapter",
          ttlSeconds: 120,
        });
        const leased = createPublishContext(
          pool,
          { workItemId, resourceKey, reviewLens: "review", leaseEpoch: 1 },
          records,
        );
        await leased.record({ step: "summary_comment", detail: { version: 1 } });
        await pool.query(
          "UPDATE pr_actor_leases SET holder_id = NULL, work_item_id = NULL WHERE resource_key = $1",
          [resourceKey],
        );
        await expect(
          leased.record({ step: "summary_comment", detail: { version: 2 } }),
        ).rejects.toMatchObject({ code: "agent_work.pr_actor_lease_lost" });
        expect(await ctx.completed("summary_comment")).toEqual({ version: 1 });
      } finally {
        await pool.query("DELETE FROM pr_actor_leases WHERE resource_key = $1", [resourceKey]);
        await pool.query("DELETE FROM publish_records WHERE resource_key = $1", [resourceKey]);
        await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
      }
    },
  );

  it.each(["postgres", "fake"] as const)(
    "retains isolated intent snapshots and fences transitions through %s",
    async (adapter) => {
      const workItemId = randomUUID();
      const resourceKey = `integration/intent-adapter-${randomUUID()}#1`;
      await pool.query(
        `INSERT INTO agent_work_items
         (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
       VALUES ($1, 'review', 'slash', 'running', 'o', 'r', 1, 42, 'abc1234', 'review', $2, '{}')`,
        [workItemId, resourceKey],
      );
      const store = adapter === "postgres" ? postgresPublishStore : createFakePublishStore();
      const operationKey = `adapter:${resourceKey}`;
      const detail = { nested: { kept: true } };
      try {
        await acquirePrActorLease(pool, {
          resourceKey,
          workType: "review",
          workItemId,
          holderId: "m8-intent-adapter",
          ttlSeconds: 120,
        });
        const first = await store.persistOperationIntent(pool, {
          workItemId,
          operationKey,
          mutationKind: "github.test",
          leaseEpoch: 1,
          detail,
        });
        detail.nested.kept = false;
        expect(await store.getOperationIntent(pool, workItemId, operationKey)).toMatchObject({
          detail: { nested: { kept: true } },
        });
        const snapshot = await store.getOperationIntent(pool, workItemId, operationKey);
        if (isRecord(snapshot?.detail.nested)) snapshot.detail.nested.kept = false;
        expect(await store.getOperationIntent(pool, workItemId, operationKey)).toMatchObject({
          detail: { nested: { kept: true } },
        });
        const conflict = await store.persistOperationIntent(pool, {
          workItemId,
          operationKey,
          mutationKind: "github.other",
          leaseEpoch: 1,
          detail: { wrong: true },
        });
        expect(conflict).toMatchObject({
          id: first.id,
          mutationKind: "github.test",
          detail: { nested: { kept: true } },
        });
        await store.reconcileOperationIntent(pool, {
          workItemId,
          operationKey,
          status: "failed",
          leaseEpoch: 1,
        });
        await store.mergeOperationIntentDetail(pool, {
          workItemId,
          operationKey,
          leaseEpoch: 1,
          detail: { __mutating: true },
        });
        expect(await store.listPendingOperationIntents(pool, workItemId)).toMatchObject([
          { operationKey, status: "pending", detail: { __mutating: true } },
        ]);
        await pool.query(
          "UPDATE pr_actor_leases SET holder_id = NULL, work_item_id = NULL WHERE resource_key = $1",
          [resourceKey],
        );
        await expect(
          store.persistOperationIntent(pool, {
            workItemId,
            operationKey,
            mutationKind: "github.test",
            leaseEpoch: 1,
          }),
        ).rejects.toMatchObject({ code: "agent_work.pr_actor_lease_lost" });
        await expect(
          store.mergeOperationIntentDetail(pool, {
            workItemId,
            operationKey,
            leaseEpoch: 1,
            detail: { changed: true },
          }),
        ).rejects.toMatchObject({ code: "agent_work.pr_actor_lease_lost" });
        await expect(
          store.reconcileOperationIntent(pool, {
            workItemId,
            operationKey,
            status: "reconciled",
            leaseEpoch: 1,
          }),
        ).rejects.toMatchObject({ code: "agent_work.pr_actor_lease_lost" });
        expect(await store.getOperationIntent(pool, workItemId, operationKey)).toMatchObject({
          status: "pending",
          detail: { __mutating: true },
        });
        await store.reconcileOperationIntent(pool, {
          workItemId,
          operationKey,
          status: "outcome_unknown",
          leaseEpoch: null,
        });
        expect(
          await store.mergeOperationIntentDetail(pool, {
            workItemId,
            operationKey,
            detail: { changed: true },
          }),
        ).toBeNull();
      } finally {
        await pool.query("DELETE FROM pr_actor_leases WHERE resource_key = $1", [resourceKey]);
        await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
      }
    },
  );

  it.each([
    "accepted",
    "partial",
    "wrong branch",
    "wrong inventory",
    "wrong remote branch",
    "wrong remote tip",
    "missing plan",
    "incomplete plan",
    "wrong retained base",
    "wrong retained inventory",
    "observation outage",
    "closed after acceptance",
    "cancel during evidence",
  ] as const)(
    "recovers interrupted triage from retained pre-push evidence: %s",
    async (scenario) => {
      const workItemId = randomUUID();
      const resourceKey = `integration/triage-interrupted-${randomUUID()}#1`;
      const baseHeadSha = "a".repeat(40);
      const firstSha = "b".repeat(40);
      const pushedHeadSha = "c".repeat(40);
      const commits = [
        { sha: firstSha, subject: "fix: first", diff: "+first\n" },
        { sha: pushedHeadSha, subject: "fix: second", diff: "+second\n" },
      ];
      const payload = {
        verdicts: [
          { verdict: "fixed", threadRootCommentId: 1, commitSha: pushedHeadSha, evidence: "fixed" },
        ],
      };
      await pool.query(
        `INSERT INTO agent_work_items
           (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
         VALUES ($1, 'triage', 'slash', 'running', 'o', 'r', 1, 42, $3, NULL, $2, '{}')`,
        [workItemId, resourceKey, baseHeadSha],
      );
      const operationKey = triagePushOperationKey(resourceKey);
      const pushPlan = {
        pushOutcome: "pushed",
        baseHeadSha:
          scenario === "incomplete plan"
            ? undefined
            : scenario === "wrong retained base"
              ? "d".repeat(40)
              : baseHeadSha,
        headRef: "branch",
        pushedHeadSha,
        pushedShas: [firstSha, pushedHeadSha],
        commits,
        payload,
        threadRootCommentIds: scenario === "wrong retained inventory" ? [2] : [1],
      };
      const fake = createFakePrSurface(
        { owner: "o", repo: "r", prNumber: 1 },
        { headSha: pushedHeadSha },
      );
      if (scenario === "wrong remote branch")
        fake.controls.setPullRequestBranchInfo({ headRef: "other", sameRepo: true });
      if (scenario === "wrong remote tip") fake.controls.setHeadSha(firstSha);
      if (scenario === "closed after acceptance")
        fake.controls.setPullRequest({
          additions: 1,
          deletions: 0,
          title: "",
          body: null,
          changed_files: 1,
          state: "closed",
          merged: false,
          merged_at: null,
          head: { sha: pushedHeadSha, ref: "branch", repo: { full_name: "o/r" } },
          base: { repo: { full_name: "o/r" } },
        });
      fake.controls.setPushedCommits(
        (scenario === "partial" ? commits.slice(0, 1) : commits).map((commit) => ({
          sha: commit.sha,
          subject: commit.subject,
        })),
      );
      const gitAuth = vi.spyOn(fake.surface, "gitCredentialAuth");
      try {
        await intentRepository.persistOperationIntent(pool, {
          workItemId,
          operationKey,
          mutationKind: "github.triage_push",
          detail: {
            step: "triage_push",
            resourceKey,
            reviewLens: "triage",
            ...(scenario !== "missing plan" ? { pushPlan } : {}),
            __mutating: true,
          },
        });
        if (scenario === "observation outage")
          vi.spyOn(fake.surface, "listPushedCommits").mockRejectedValue(
            new Error("temporary provider read failure"),
          );
        if (scenario === "cancel during evidence")
          vi.spyOn(fake.surface, "listPushedCommits").mockImplementation(async () => {
            await pool.query(
              "UPDATE agent_work_items SET cancel_requested_at = now() WHERE id = $1",
              [workItemId],
            );
            return commits;
          });
        const recovery = () =>
          recoverTriagePublication({
            pool,
            workItemId,
            resourceKey,
            installationId: 42,
            prSurface: fake.surface,
            owner: "o",
            repo: "r",
            prNumber: 1,
            headSha: pushedHeadSha,
            headRef: scenario === "wrong branch" ? "other" : "branch",
            inventory: [
              {
                rootCommentId: scenario === "wrong inventory" ? 2 : 1,
                lens: "review",
                path: "src/app.ts",
                line: 1,
                severity: "P1",
                titleSnippet: "Bug",
                humanReplies: [],
                threadUrl: "https://github.test/thread",
              },
            ],
            resolutionByRootCommentId: new Map(),
            previouslyResolvedCount: 0,
            leaseEpoch: null,
          });
        if (scenario === "accepted" || scenario === "closed after acceptance") {
          expect(await recovery()).toMatchObject({
            pushOutcome: scenario === "accepted" ? "pushed" : "closed",
          });
          const record = await createPublishContext(pool, {
            workItemId,
            resourceKey,
            reviewLens: "triage",
          }).completed("triage_push");
          expect(record).toMatchObject(
            scenario === "accepted"
              ? pushPlan
              : { pushOutcome: "closed", attemptedShas: pushPlan.pushedShas },
          );
          const report = fake.controls.getProgressComment("## PR Agent Triage")?.body;
          if (scenario === "accepted") {
            expect(report).toContain(firstSha.slice(0, 7));
            expect(report).toContain(pushedHeadSha.slice(0, 7));
          } else {
            expect(report).toContain("closed or merged");
            expect(report).not.toContain("Pushed commits:");
            expect(
              fake.controls.events.filter(
                (event) => event.kind === "replyAt" || event.kind === "resolveInlineReviewThread",
              ),
            ).toHaveLength(0);
          }
        } else {
          await expect(recovery()).rejects.toMatchObject({
            code:
              scenario === "cancel during evidence"
                ? "triage.cancelled"
                : scenario === "observation outage"
                  ? "operation_intent.recovery_failed"
                  : "operation_intent.mutation_outcome_unknown",
          });
          expect(
            await createPublishContext(pool, {
              workItemId,
              resourceKey,
              reviewLens: "triage",
            }).completed("triage_push"),
          ).toBeNull();
          expect(
            fake.controls.events.filter(
              (event) =>
                event.kind === "upsertProgressComment" ||
                event.kind === "replyAt" ||
                event.kind === "resolveInlineReviewThread",
            ),
          ).toHaveLength(0);
          if (scenario !== "observation outage" && scenario !== "cancel during evidence") {
            const intent = await intentRepository.getOperationIntent(
              pool,
              workItemId,
              operationKey,
            );
            expect(intent).toMatchObject({
              status: "outcome_unknown",
              detail: { unknownResolution: "terminal" },
            });
            await expect(recovery()).rejects.toMatchObject({
              code: "operation_intent.mutation_outcome_unknown",
            });
          }
        }
        expect(gitAuth).not.toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
        await pool.query("DELETE FROM publish_records WHERE resource_key = $1", [resourceKey]);
        await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
      }
    },
  );

  it.each(["cancel before push", "cancel during push", "lease lost during push"] as const)(
    "blocks feature publication across %s",
    async (scenario) => {
      const workItemId = randomUUID();
      const resourceKey = `integration/triage-cancel-${randomUUID()}#1`;
      const headSha = "a".repeat(40);
      const commitSha = "b".repeat(40);
      await pool.query(
        `INSERT INTO agent_work_items
           (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
         VALUES ($1, 'triage', 'slash', 'running', 'o', 'r', 1, 42, $3, NULL, $2, '{}')`,
        [workItemId, resourceKey, headSha],
      );
      await acquirePrActorLease(pool, {
        resourceKey,
        workType: "triage",
        workItemId,
        holderId: "m8-test",
        ttlSeconds: 120,
      });
      const fake = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 }, { headSha });
      const push = vi.fn(async () => {
        if (scenario === "cancel during push")
          await pool.query(
            "UPDATE agent_work_items SET cancel_requested_at = now() WHERE id = $1",
            [workItemId],
          );
        if (scenario === "lease lost during push")
          await pool.query(
            "UPDATE pr_actor_leases SET holder_id = NULL, work_item_id = NULL WHERE resource_key = $1",
            [resourceKey],
          );
      });
      try {
        if (scenario === "cancel before push")
          await pool.query(
            "UPDATE agent_work_items SET cancel_requested_at = now() WHERE id = $1",
            [workItemId],
          );
        await expect(
          publishTriage({
            pool,
            workItemId,
            resourceKey,
            installationId: 42,
            prSurface: fake.surface,
            owner: "o",
            repo: "r",
            prNumber: 1,
            headSha,
            checkout: {
              headRef: "branch",
              push,
              listCommittedShas: () => [commitSha],
              listCommittedDetails: () => [
                { sha: commitSha, subject: "fix: issue", diff: "+fixed\n" },
              ],
            },
            inventory: [
              {
                rootCommentId: 1,
                lens: "review",
                path: "src/app.ts",
                line: 1,
                severity: "P1",
                titleSnippet: "Bug",
                humanReplies: [],
                threadUrl: "https://github.test/thread",
              },
            ],
            resolutionByRootCommentId: new Map(),
            payload: {
              verdicts: [
                { verdict: "fixed", threadRootCommentId: 1, commitSha, evidence: "fixed" },
              ],
            },
            previouslyResolvedCount: 0,
            leaseEpoch: 1,
          }),
        ).rejects.toMatchObject({
          code:
            scenario === "lease lost during push"
              ? "agent_work.pr_actor_lease_lost"
              : "triage.cancelled",
        });
        expect(push).toHaveBeenCalledTimes(scenario === "cancel before push" ? 0 : 1);
        expect(
          await createPublishContext(pool, {
            workItemId,
            resourceKey,
            reviewLens: "triage",
          }).completed("triage_push"),
        ).toBeNull();
        expect(
          fake.controls.events.filter(
            (event) =>
              event.kind === "upsertProgressComment" ||
              event.kind === "replyAt" ||
              event.kind === "resolveInlineReviewThread",
          ),
        ).toHaveLength(0);
      } finally {
        await pool.query("DELETE FROM pr_actor_leases WHERE resource_key = $1", [resourceKey]);
        await pool.query("DELETE FROM publish_records WHERE resource_key = $1", [resourceKey]);
        await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
      }
    },
  );

  it("refuses to label a regenerated checkout pushed from another plan's stashed result", async () => {
    const workItemId = randomUUID();
    const resourceKey = `integration/triage-cached-plan-${randomUUID()}#1`;
    const headSha = "a".repeat(40);
    const selectedSha = "b".repeat(40);
    const acceptedSha = "c".repeat(40);
    const operationKey = triagePushOperationKey(resourceKey);
    const fake = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 1 },
      { headSha: acceptedSha },
    );
    const push = vi.fn(async () => undefined);
    await pool.query(
      `INSERT INTO agent_work_items
         (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
       VALUES ($1, 'triage', 'slash', 'running', 'o', 'r', 1, 42, $3, NULL, $2, '{}')`,
      [workItemId, resourceKey, headSha],
    );
    try {
      await intentRepository.persistOperationIntent(pool, {
        workItemId,
        operationKey,
        mutationKind: "github.triage_push",
        detail: {
          pushPlan: {
            pushOutcome: "pushed",
            baseHeadSha: headSha,
            headRef: "branch",
            pushedHeadSha: acceptedSha,
            pushedShas: [acceptedSha],
            commits: [{ sha: acceptedSha, subject: "fix: accepted", diff: "+old\n" }],
            payload: {
              verdicts: [
                {
                  verdict: "fixed",
                  threadRootCommentId: 1,
                  commitSha: acceptedSha,
                  evidence: "old",
                },
              ],
            },
            threadRootCommentIds: [1],
          },
        },
      });
      await intentRepository.reconcileOperationIntent(pool, {
        workItemId,
        operationKey,
        status: "reconciled",
        detail: { __result: null },
      });
      await expect(
        publishTriage({
          pool,
          workItemId,
          resourceKey,
          installationId: 42,
          prSurface: fake.surface,
          owner: "o",
          repo: "r",
          prNumber: 1,
          headSha,
          checkout: {
            headRef: "branch",
            push,
            listCommittedShas: () => [selectedSha],
            listCommittedDetails: () => [{ sha: selectedSha, subject: "fix: new", diff: "+new\n" }],
          },
          inventory: [
            {
              rootCommentId: 1,
              lens: "review",
              path: "src/app.ts",
              line: 1,
              severity: "P1",
              titleSnippet: "Bug",
              humanReplies: [],
              threadUrl: "https://github.test/thread",
            },
          ],
          resolutionByRootCommentId: new Map(),
          payload: {
            verdicts: [
              { verdict: "fixed", threadRootCommentId: 1, commitSha: selectedSha, evidence: "new" },
            ],
          },
          previouslyResolvedCount: 0,
          leaseEpoch: null,
        }),
      ).rejects.toMatchObject({ code: "operation_intent.mutation_outcome_unknown" });
      expect(push).not.toHaveBeenCalled();
      expect(
        await createPublishContext(pool, {
          workItemId,
          resourceKey,
          reviewLens: "triage",
        }).completed("triage_push"),
      ).toBeNull();
      expect(fake.controls.getProgressComment("## PR Agent Triage")).toBeNull();
    } finally {
      await pool.query("DELETE FROM publish_records WHERE resource_key = $1", [resourceKey]);
      await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
    }
  });

  it("retains the selected retry plan before delegation and recovers it without another push", async () => {
    const workItemId = randomUUID();
    const resourceKey = `integration/triage-rearmed-${randomUUID()}#1`;
    const headSha = "a".repeat(40);
    const commitSha = "b".repeat(40);
    const operationKey = triagePushOperationKey(resourceKey);
    const payload = {
      verdicts: [
        { verdict: "fixed" as const, threadRootCommentId: 1, commitSha, evidence: "fixed" },
      ],
    };
    const commits = [{ sha: commitSha, subject: "fix: selected retry", diff: "+fixed\n" }];
    const inventory = [
      {
        rootCommentId: 1,
        lens: "review" as const,
        path: "src/app.ts",
        line: 1,
        severity: "P1" as const,
        titleSnippet: "Bug",
        humanReplies: [],
        threadUrl: "https://github.test/thread",
      },
    ];
    const fake = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 }, { headSha });
    await pool.query(
      `INSERT INTO agent_work_items
         (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
       VALUES ($1, 'triage', 'slash', 'running', 'o', 'r', 1, 42, $3, NULL, $2, '{}')`,
      [workItemId, resourceKey, headSha],
    );
    let delegated: intentRepository.OperationIntentRow | null = null;
    const push = vi.fn(async () => {
      delegated = await intentRepository.getOperationIntent(pool, workItemId, operationKey);
      throw new Error("Provider connection interrupted");
    });
    try {
      await intentRepository.persistOperationIntent(pool, {
        workItemId,
        operationKey,
        mutationKind: "github.triage_push",
        detail: { pushPlan: { pushedHeadSha: "c".repeat(40) }, __mutating: false },
      });
      await expect(
        publishTriage({
          pool,
          workItemId,
          resourceKey,
          installationId: 42,
          prSurface: fake.surface,
          owner: "o",
          repo: "r",
          prNumber: 1,
          headSha,
          checkout: {
            headRef: "branch",
            push,
            listCommittedShas: () => [commitSha],
            listCommittedDetails: () => commits,
          },
          inventory,
          resolutionByRootCommentId: new Map(),
          payload,
          previouslyResolvedCount: 0,
          leaseEpoch: null,
        }),
      ).rejects.toThrow("Provider connection interrupted");
      expect(delegated).toMatchObject({
        detail: {
          __mutating: true,
          pushPlan: {
            baseHeadSha: headSha,
            headRef: "branch",
            pushedHeadSha: commitSha,
            pushedShas: [commitSha],
            commits,
            payload,
            threadRootCommentIds: [1],
          },
        },
      });
      fake.controls.setHeadSha(commitSha);
      fake.controls.setPushedCommits(commits);
      expect(
        await recoverTriagePublication({
          pool,
          workItemId,
          resourceKey,
          installationId: 42,
          prSurface: fake.surface,
          owner: "o",
          repo: "r",
          prNumber: 1,
          headSha: commitSha,
          headRef: "branch",
          inventory,
          resolutionByRootCommentId: new Map(),
          previouslyResolvedCount: 0,
          leaseEpoch: null,
        }),
      ).toMatchObject({ pushOutcome: "pushed" });
      expect(push).toHaveBeenCalledTimes(1);
      expect(fake.controls.getProgressComment("## PR Agent Triage")?.body).toContain(
        commitSha.slice(0, 7),
      );
    } finally {
      await pool.query("DELETE FROM publish_records WHERE resource_key = $1", [resourceKey]);
      await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
    }
  });

  it.each(["head", "inventory", "partial", "branch"] as const)(
    "refuses mismatched retained triage evidence: %s",
    async (mismatch) => {
      const workItemId = randomUUID();
      const resourceKey = `integration/triage-owner-${randomUUID()}#1`;
      const headSha = "b".repeat(40);
      await pool.query(
        `INSERT INTO agent_work_items
           (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
         VALUES ($1, 'triage', 'slash', 'running', 'o', 'r', 1, 42, $3, NULL, $2, '{}')`,
        [workItemId, resourceKey, headSha],
      );
      const fake = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
      try {
        await createPublishContext(pool, {
          workItemId,
          resourceKey,
          reviewLens: "triage",
          leaseEpoch: null,
        }).record({
          step: "triage_push",
          detail: {
            pushOutcome: "pushed",
            baseHeadSha: "a".repeat(40),
            headRef: mismatch === "branch" ? "another-branch" : "main",
            pushedHeadSha: mismatch === "head" ? "c".repeat(40) : headSha,
            pushedShas: mismatch === "partial" ? [] : [headSha],
            commits: [{ sha: headSha, subject: "fix: issue", diff: "+fixed\n" }],
            payload: {
              verdicts: [
                {
                  verdict: "fixed",
                  threadRootCommentId: 1,
                  commitSha: headSha,
                  evidence: "fixed",
                },
              ],
            },
          },
        });
        expect(
          await recoverTriagePublication({
            pool,
            workItemId,
            resourceKey,
            installationId: 42,
            prSurface: fake.surface,
            owner: "o",
            repo: "r",
            prNumber: 1,
            headSha,
            headRef: "main",
            inventory:
              mismatch === "inventory"
                ? []
                : [
                    {
                      rootCommentId: 1,
                      lens: "review",
                      path: "src/app.ts",
                      line: 1,
                      severity: "P1",
                      titleSnippet: "Bug",
                      humanReplies: [],
                      threadUrl: "https://github.test/thread",
                    },
                  ],
            resolutionByRootCommentId: new Map(),
            previouslyResolvedCount: 0,
            leaseEpoch: null,
          }),
        ).toBeNull();
        expect(fake.controls.events).toHaveLength(0);
      } finally {
        await pool.query("DELETE FROM publish_records WHERE resource_key = $1", [resourceKey]);
        await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
      }
    },
  );

  it("keeps the golden operation, marker, queue, and telemetry wire identities", () => {
    const resourceKey = prResourceKey("golden", "repo", 7);
    const batchId = deterministicInlineBatchId({
      workItemId: "golden-work",
      headSha: "abc1234",
      findingIds: ["f_01J00000000000000000000002", "f_01J00000000000000000000001"],
    });
    const keys = [
      askReplyOperationKey(resourceKey),
      askReplyOperationKey(resourceKey, 70),
      askFailureReplyOperationKey(resourceKey),
      askFailureReplyOperationKey(resourceKey, 70),
      descriptionPrBodyOperationKey(resourceKey),
      reviewInlineBatchOperationKey(batchId),
      reviewSummaryOperationKey(resourceKey, "review"),
      triagePushOperationKey(resourceKey),
      triageThreadOperationKey(70),
      triageReportOperationKey(resourceKey),
      triagePreviewOperationKey(resourceKey),
      verificationThreadOperationKey(70),
      reviewCheckOperationKey("golden-work"),
      ownVerdictCloseOperationKey({
        workItemId: "golden-work",
        resourceKey,
        reviewLens: "review",
      }),
      ...(["pending", "success", "failure", "error"] as const).map((state) =>
        reviewCommitStatusOperationKey(resourceKey, "abc1234", state),
      ),
      reviewLabelsOperationKey(resourceKey),
    ];
    expect(keys).toEqual([
      "ask:reply:golden/repo#7",
      "ask:reply:golden/repo#7:70",
      "ask:failure_reply:golden/repo#7",
      "ask:failure_reply:golden/repo#7:70",
      "description:pr_body:golden/repo#7",
      "review:inline:cc23cc57c4010b1fbf7eb7c487896581",
      "review:summary:review:golden/repo#7",
      "triage:push:golden/repo#7",
      "triage:thread:70",
      "triage:report:golden/repo#7",
      "triage:preview:golden/repo#7",
      "verification:thread:70",
      "review:check_run:golden-work",
      "review:check_run_close:golden-work:review",
      "review:commit_status:golden/repo#7:abc1234:pending",
      "review:commit_status:golden/repo#7:abc1234:success",
      "review:commit_status:golden/repo#7:abc1234:failure",
      "review:commit_status:golden/repo#7:abc1234:error",
      "review:labels:golden/repo#7",
    ]);
    expect([
      operationIntentMarker("review:summary:review:golden/repo#7", "golden-work"),
      withProgressRevisionComment("Golden progress", 7, "golden/work"),
      withProgressRevisionComment("Legacy progress", 7),
      renderStaleReviewMetadataComment({ headSha: "abc1234", mode: "review", stale: false }),
      renderReviewPointerLensMarker("review-security"),
      renderCiRollupMarker("abc1234", 3, "passing"),
      renderCiActionPhrase("CI is passing"),
      renderCiSummaryCell(
        { status: "passing", headline: "CI is passing", failures: [] },
        "abc1234",
        3,
      ),
      wrapDescriptionAgentBlock("Golden description"),
    ]).toEqual([
      "<!-- pr-agent:operation-intent dccbbf3d94b8df60ea6d339e -->",
      "Golden progress\n<!-- pr-agent:progress-revision workItemId=golden%2Fwork value=7 -->",
      "Legacy progress\n<!-- pr-agent:progress-revision 7 -->",
      "<!-- pr-agent:review-meta headSha=abc1234 lens=review stale=false -->",
      "<!-- pr-agent:review-pointer lens=review-security -->",
      "<!-- pr-agent:ci-rollup head=abc1234 v=3 -->passing<!-- /pr-agent:ci-rollup -->",
      "<!-- pr-agent:ci-action fmt=1 -->CI is passing<!-- /pr-agent:ci-action -->",
      "<!-- pr-agent:ci-summary head=abc1234 v=3 fmt=1 -->CI is passing<!-- /pr-agent:ci-summary -->",
      "<!-- PR_AGENT_DESCRIPTION_BEGIN -->\nGolden description\n<!-- PR_AGENT_DESCRIPTION_END -->",
    ]);
    expect([...WORKER_CONSUMER_QUEUES].toSorted()).toEqual([
      "agent-work-ack",
      "agent-work-ask",
      "agent-work-ci-projection",
      "agent-work-description",
      "agent-work-retention",
      "agent-work-review",
      "agent-work-triage",
      "agent-work-verification",
    ]);
    expect([...WORKER_DLQ_QUEUES].toSorted()).toEqual([
      "agent-work-ack-dead",
      "agent-work-ask-dead",
      "agent-work-ci-projection-dead",
      "agent-work-description-dead",
      "agent-work-review-dead",
      "agent-work-triage-dead",
      "agent-work-verification-dead",
    ]);
    const capture = vi.spyOn(analytics, "captureEvent").mockImplementation(() => {});
    const item = {
      id: "golden-work",
      installationId: 42,
      owner: "golden",
      repo: "repo",
      prNumber: 7,
      headSha: "abc1234",
    };
    recordWorkCompleted({
      item,
      workType: "review",
      durationMs: 120,
      attemptCount: 1,
      completion: {
        kind: "review-profile",
        outcome: "published",
        durationMs: 120,
        attemptCount: 1,
        publish: { publishAttempts: 0, publishStepCount: 5 },
        reviewLens: "review",
        source: "slash",
        findingsCount: 2,
      },
      ci: { rollup: "passing", failingCount: 0, authored: false },
    });
    captureWebhookReceived({
      githubEvent: "pull_request",
      delivery: "golden-delivery",
      elapsedMs: 10,
      outcome: "accepted",
      reason: "automated_review_enqueued",
    });
    captureWorkRetried({
      workItemId: item.id,
      ...item,
      workType: "review",
      attemptCount: 1,
      nextAttempt: 2,
      retryDisposition: "transient",
      escalationKinds: ["tool_rounds"],
      failure: { failureDomain: "github", errorKind: "rate_limit" },
    });
    captureCiStateChanged({
      ...item,
      fromRollup: "pending",
      toRollup: "passing",
      version: 3,
    });
    expect(capture.mock.calls.map(([event]) => event)).toEqual([
      {
        distinctId: "installation:42",
        event: "work completed",
        properties: {
          work_item_id: "golden-work",
          work_type: "review",
          outcome: "published",
          reason: "published",
          duration_ms: 120,
          attempt_count: 1,
          owner: "golden",
          repo: "repo",
          pr_number: 7,
          head_sha: "abc1234",
          publish_attempts: 0,
          publish_step_count: 5,
          review_lens: "review",
          source: "slash",
          findings_count: 2,
          ci_rollup: "passing",
          ci_failing_count: 0,
          ci_authored: false,
        },
      },
      {
        distinctId: "server",
        event: "webhook received",
        properties: {
          github_event: "pull_request",
          delivery: "golden-delivery",
          elapsed_ms: 10,
          outcome: "accepted",
          reason: "automated_review_enqueued",
        },
      },
      {
        distinctId: "installation:42",
        event: "work item retried",
        properties: {
          work_item_id: "golden-work",
          work_type: "review",
          owner: "golden",
          repo: "repo",
          pr_number: 7,
          head_sha: "abc1234",
          attempt_count: 1,
          next_attempt: 2,
          retry_disposition: "transient",
          escalation_kinds: ["tool_rounds"],
          failure_domain: "github",
          error_kind: "rate_limit",
        },
      },
      {
        distinctId: "installation:42",
        event: "ci state changed",
        properties: {
          owner: "golden",
          repo: "repo",
          head_sha: "abc1234",
          from_rollup: "pending",
          to_rollup: "passing",
          version: 3,
        },
      },
    ]);
  });

  it.each([
    ["reconciled", true],
    ["pending", true],
    ["outcome_unknown", true],
    ["failed", true],
    ["reconciled", false],
    ["pending", false],
    ["outcome_unknown", false],
    ["failed", false],
  ] as const)(
    "reuses the retained non-default description child in %s (parent frame: %s)",
    async (status, framed) => {
      const workItemId = randomUUID();
      const parent = framed ? "golden:historical-description" : undefined;
      const marker = "golden-historical-marker";
      const hash = "50066c7921debb1bef12c704a6c3d26fc43acbd7d647bcb52877a0847fbf08d7";
      const key =
        parent == null
          ? `pr-surface:publishDescription:${hash}`
          : `${parent}:surface:publishDescription:${hash}`;
      const update = { title: "Golden title", body: "Golden description" };
      const result = { prNumber: 7, bodyUpdated: true };
      const detail = {
        surfaceMethod: "publishDescription",
        inputHash: hash,
        ...(parent == null ? {} : { parentOperationKey: parent }),
        operationMarker: marker,
        __mutating: true,
        ...(status === "reconciled" ? { __result: result } : {}),
        ...(status === "failed" ? { errorCode: "operation_intent.mutation_failed" } : {}),
      };
      await pool.query(
        `INSERT INTO agent_work_items (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, resource_key)
      VALUES ($1, 'description', 'slash', 'running', 'golden', 'repo', 7, 42, 'abc1234', $2)`,
        [workItemId, `golden/${workItemId}#7`],
      );
      try {
        await pool.query(
          `INSERT INTO operation_intents (id, work_item_id, operation_key, mutation_kind, status, detail)
        VALUES ($1, $2, $3, 'github.pr_surface.publishDescription', $4, $5::jsonb)`,
          [randomUUID(), workItemId, key, status, JSON.stringify(detail)],
        );
        const otherKey = `other:surface:publishDescription:${hash}`;
        await pool.query(
          `INSERT INTO operation_intents (id, work_item_id, operation_key, mutation_kind, status, detail)
        VALUES ($1, $2, $3, 'github.pr_surface.publishDescription', 'pending', $4::jsonb)`,
          [
            randomUUID(),
            workItemId,
            otherKey,
            JSON.stringify({ ...detail, parentOperationKey: "other", __result: null }),
          ],
        );
        const otherMarkerHash = "a".repeat(64);
        const otherMarkerKey =
          parent == null
            ? `pr-surface:publishDescription:${otherMarkerHash}`
            : `${parent}:surface:publishDescription:${otherMarkerHash}`;
        await pool.query(
          `INSERT INTO operation_intents (id, work_item_id, operation_key, mutation_kind, status, detail)
           VALUES ($1, $2, $3, 'github.pr_surface.publishDescription', 'pending', $4::jsonb)`,
          [
            randomUUID(),
            workItemId,
            otherMarkerKey,
            JSON.stringify({
              ...detail,
              inputHash: otherMarkerHash,
              operationMarker: "another-description-marker",
            }),
          ],
        );
        const before = (
          await pool.query(
            "SELECT * FROM operation_intents WHERE work_item_id=$1 AND operation_key IN ($2,$3) ORDER BY operation_key",
            [workItemId, otherKey, otherMarkerKey],
          )
        ).rows;
        const { surface, controls } = createFakePrSurface(
          { owner: "golden", repo: "repo", prNumber: 7 },
          {
            mutationBoundary: {
              signal: new AbortController().signal,
              confirmLeaseHeld: () => Promise.resolve(),
              run: <T>(mutation: PrSurfaceMutation, mutate: () => Promise<T>) =>
                publishOnce<T>({
                  fence: fenceForEpoch(null),
                  client: pool,
                  workItemId,
                  operationKey: mutation.operationKey,
                  mutationKind: mutation.mutationKind,
                  detail: mutation.detail,
                  recover: (intent) => recoverPrSurfaceMutation(surface, intent),
                  mutate,
                }),
            },
          },
        );
        const replay = () =>
          parent == null
            ? surface.updatePullRequest(update, marker)
            : runInOperationIntentFrame(parent, () => surface.updatePullRequest(update, marker));
        if (status === "pending" || status === "outcome_unknown") {
          await expect(replay()).rejects.toMatchObject({
            code: "operation_intent.mutation_outcome_unknown",
          });
          await expect(replay()).rejects.toMatchObject({
            code: "operation_intent.mutation_outcome_unknown",
          });
        } else {
          await expect(replay()).resolves.toMatchObject({ prNumber: 7 });
          await expect(replay()).resolves.toMatchObject({ prNumber: 7 });
        }
        expect(controls.events.filter((event) => event.kind === "updatePullRequest")).toHaveLength(
          status === "failed" ? 1 : 0,
        );
        const rows = (
          await pool.query(
            "SELECT operation_key, status, detail FROM operation_intents WHERE work_item_id=$1 AND operation_key NOT IN ($2,$3)",
            [workItemId, otherKey, otherMarkerKey],
          )
        ).rows;
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          operation_key: key,
          status:
            status === "pending" || status === "outcome_unknown" ? "outcome_unknown" : "reconciled",
          detail: { inputHash: hash, surfaceMethod: "publishDescription", operationMarker: marker },
        });
        expect(
          (
            await pool.query(
              "SELECT * FROM operation_intents WHERE work_item_id=$1 AND operation_key IN ($2,$3) ORDER BY operation_key",
              [workItemId, otherKey, otherMarkerKey],
            )
          ).rows,
        ).toEqual(before);
      } finally {
        await pool.query("DELETE FROM agent_work_items WHERE id=$1", [workItemId]);
      }
    },
  );

  it.each(["ambiguous", "malformed", "missing-marker"])(
    "refuses %s retained description identity without touching rows",
    async (mode) => {
      const workItemId = randomUUID();
      const parent = "golden:historical-description";
      const marker = mode === "missing-marker" ? undefined : "golden-historical-marker";
      const hash = "50066c7921debb1bef12c704a6c3d26fc43acbd7d647bcb52877a0847fbf08d7";
      await pool.query(
        `INSERT INTO agent_work_items (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, resource_key)
      VALUES ($1, 'description', 'slash', 'running', 'golden', 'repo', 7, 42, 'abc1234', $2)`,
        [workItemId, `golden/${workItemId}#7`],
      );
      try {
        for (const identity of mode === "ambiguous" ? [hash, "a".repeat(64)] : [hash]) {
          await pool.query(
            `INSERT INTO operation_intents (id, work_item_id, operation_key, mutation_kind, status, detail)
          VALUES ($1, $2, $3, 'github.pr_surface.publishDescription', 'pending', $4::jsonb)`,
            [
              randomUUID(),
              workItemId,
              `${parent}:surface:publishDescription:${identity}`,
              JSON.stringify({
                surfaceMethod: "publishDescription",
                parentOperationKey: parent,
                inputHash: mode === "malformed" ? "wrong" : identity,
                ...(marker == null ? {} : { operationMarker: marker }),
                __mutating: true,
              }),
            ],
          );
        }
        const before = (
          await pool.query(
            "SELECT * FROM operation_intents WHERE work_item_id=$1 ORDER BY operation_key",
            [workItemId],
          )
        ).rows;
        const { surface, controls } = createFakePrSurface(
          { owner: "golden", repo: "repo", prNumber: 7 },
          {
            mutationBoundary: {
              signal: new AbortController().signal,
              confirmLeaseHeld: () => Promise.resolve(),
              run: <T>(mutation: PrSurfaceMutation, mutate: () => Promise<T>) =>
                publishOnce<T>({
                  fence: fenceForEpoch(null),
                  client: pool,
                  workItemId,
                  operationKey: mutation.operationKey,
                  mutationKind: mutation.mutationKind,
                  detail: mutation.detail,
                  recover: (intent) => recoverPrSurfaceMutation(surface, intent),
                  mutate,
                }),
            },
          },
        );
        await expect(
          runInOperationIntentFrame(parent, () =>
            surface.updatePullRequest(
              { title: "Golden title", body: "Golden description" },
              marker,
            ),
          ),
        ).rejects.toMatchObject({ code: "operation_intent.description_identity_conflict" });
        expect(controls.events.filter((event) => event.kind === "updatePullRequest")).toHaveLength(
          0,
        );
        expect(
          (
            await pool.query(
              "SELECT * FROM operation_intents WHERE work_item_id=$1 ORDER BY operation_key",
              [workItemId],
            )
          ).rows,
        ).toEqual(before);
      } finally {
        await pool.query("DELETE FROM agent_work_items WHERE id=$1", [workItemId]);
      }
    },
  );

  it("persists golden child mutation identities and publish steps, then replays quietly", async () => {
    const workItemId = randomUUID();
    const resourceKey = `integration/golden-${randomUUID()}#7`;
    await pool.query(
      `INSERT INTO agent_work_items
         (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
       VALUES ($1, 'review', 'slash', 'running', 'golden', 'repo', 7, 42, 'abc1234', 'review', $2, '{"mode":"review","source":"slash"}')`,
      [workItemId, resourceKey],
    );
    try {
      const { surface, controls } = createFakePrSurface(
        { owner: "golden", repo: "repo", prNumber: 7 },
        {
          mutationBoundary: {
            signal: new AbortController().signal,
            confirmLeaseHeld: () => Promise.resolve(),
            run: (mutation, mutate) =>
              publishOnce({
                fence: fenceForEpoch(null),
                client: pool,
                workItemId,
                operationKey: mutation.operationKey,
                mutationKind: mutation.mutationKind,
                detail: mutation.detail,
                allowsUndefinedResult: mutation.allowsUndefinedResult,
                mutate,
              }),
          },
        },
      );
      const publish = () =>
        runInOperationIntentFrame("golden:publish", async () => {
          await surface.setAcknowledgementReaction([{ kind: "pr", prNumber: 7 }], "eyes");
          await surface.replyAt({ kind: "prConversation", prNumber: 7 }, "Golden reply");
          await surface.upsertProgressComment("Golden progress", "## PR Agent Review", null);
          await surface.editComment(70, "Golden edit");
          await surface.setReviewCommitStatus("abc1234", {
            state: "pending",
            description: "Golden status",
          });
          await surface.publishThreadBatch({
            body: "Golden batch",
            event: "COMMENT",
            commitId: "abc1234",
          });
          await surface.resolveInlineReviewThread("thread-70");
          await surface.setLabels(["size:S"]);
          await surface.startReviewCheck("abc1234", "golden-work", "Golden check");
          await surface.finishReviewCheck({
            checkRunId: 70,
            conclusion: "success",
            summary: "Golden finish",
          });
          await surface.editReviewComment(70, "Golden inline edit");
          await surface.updatePullRequest(
            { title: "Golden title", body: "Golden description" },
            "golden-marker",
          );
        });
      await publish();
      const goldenMutations = [
        [
          "setAcknowledgementReaction",
          "4d09ac889232a31e821f810464fb52a090a0a1e05d301a6d2fe33b073dc6db3b",
        ],
        ["replyAt", "c0a257e85c86d90e91517cb171256feba89495bdf513c8847cf82a5a893cfd13"],
        [
          "upsertProgressComment",
          "082b4f927fc7fd1166d470f47d6b22c421085d670fa7e9738efa20c80b9abcde",
        ],
        ["editComment", "332bd21bd9b63060867ed2f14abba7b0153128d29efe17fa4c1fe6212172bdbc"],
        [
          "setReviewCommitStatus",
          "a7256e87080221c1ae6ea8aa8af01729e2a67e5b3ae40ac01fa46073691a822e",
        ],
        ["publishThreadBatch", "1624f184ccd4ad89fb30f0afd9e5ea3dfc2da5ca3c890f937de783f1f510a741"],
        [
          "resolveInlineReviewThread",
          "6644b643cb21bbc999250057a3622cf81f0f1051a8c87dd1723abef1d05f3c5e",
        ],
        ["setLabels", "1fc69e3d719739df4222b34dd74e8409741a8a9fd61f7c64c7906eefb5d4cbd6"],
        ["startReviewCheck", "cfcc743c2af2b8d92ddc6236b2f8fdc06d1d86b28ed469ea2674f085ade619c2"],
        ["finishReviewCheck", "843928f34a07ccf776768e11f5f7d20ea6a94eaa9fb6db0b505f92e90a0cbb3f"],
        ["editReviewComment", "b2e5dded37008c066689bb3a605ba1576271ea11ea15cdac0b736d7d2907f90e"],
        ["publishDescription", "4e5225fc7e449cdf82f2658758e5890a83f86ce5b6aa6a8e85479d492c437f0c"],
      ] as const;
      const intents = await pool.query(
        `SELECT operation_key, mutation_kind, status,
                detail->>'parentOperationKey' AS parent, detail->>'inputHash' AS hash
           FROM operation_intents WHERE work_item_id = $1 ORDER BY mutation_kind`,
        [workItemId],
      );
      expect(intents.rows).toEqual(
        goldenMutations
          .map(([method, hash]) => ({
            operation_key: `golden:publish:surface:${method}:${hash}`,
            mutation_kind: `github.pr_surface.${method}`,
            status: "reconciled",
            parent: "golden:publish",
            hash,
          }))
          .toSorted((left, right) => left.mutation_kind.localeCompare(right.mutation_kind)),
      );
      const effects = controls.events.length;
      await publish();
      expect(controls.events).toHaveLength(effects);
      expect(controls.replies).toHaveLength(1);
      expect(controls.threadBatches).toHaveLength(1);

      const steps = [
        ["review", "progress_comment"],
        ["review", "inline_review"],
        ["review", "summary_comment"],
        ["review", "labels"],
        ["description", "pr_body"],
        ["triage", "triage_push"],
        ["triage", "triage_thread_actions"],
        ["triage", "triage_report"],
        ["triage", "triage_preview"],
        ["review", "ci_cell"],
        ["review", "commit_status"],
        ["verification", "verification_failure"],
      ] as const satisfies readonly (readonly [string, PublishStep])[];
      for (const [reviewLens, step] of steps) {
        await createPublishContext(pool, {
          workItemId,
          resourceKey,
          reviewLens,
          step,
          leaseEpoch: null,
          githubId: 70,
          detail: { golden: true },
        }).record();
      }
      await claimSummaryCommentCreation(pool, workItemId, resourceKey, "review", null);
      await recordReviewCheckRun(pool, {
        workItemId,
        resourceKey,
        reviewLens: "review",
        githubId: 70,
        leaseEpoch: null,
      });
      await createPublishContext(pool, {
        workItemId,
        resourceKey,
        step: "ask_reply",
        githubId: 70,
        leaseEpoch: null,
        reviewLens: "ask",
      }).record();
      await saveVerificationThreadLedger(pool, {
        workItemId,
        resourceKey,
        ledger: { threads: { "70": { lastVerdict: "fixed", terminal: true } } },
        leaseEpoch: null,
      });
      const records = await pool.query(
        "SELECT review_lens, step, status FROM publish_records WHERE work_item_id = $1 ORDER BY review_lens, step",
        [workItemId],
      );
      expect(records.rows).toEqual(
        [
          ["ask", "ask_reply"],
          ["description", "pr_body"],
          ["review", "check_run"],
          ["review", "ci_cell"],
          ["review", "commit_status"],
          ["review", "inline_review"],
          ["review", "labels"],
          ["review", "progress_comment"],
          ["review", "summary_comment"],
          ["review", "summary_comment_claim"],
          ["triage", "triage_preview"],
          ["triage", "triage_push"],
          ["triage", "triage_report"],
          ["triage", "triage_thread_actions"],
          ["verification", "verification_failure"],
          ["verification", "verification_thread_actions"],
        ].map(([review_lens, step]) => ({ review_lens, step, status: "completed" })),
      );
    } finally {
      await pool.query("DELETE FROM publish_records WHERE resource_key = $1", [resourceKey]);
      await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
    }
  });

  it("publishes distinct nested batches and records each once across retries", async () => {
    const workItemId = randomUUID();
    const resourceKey = `integration/publish-batches#${randomUUID()}`;
    await pool.query(
      `INSERT INTO agent_work_items
         (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
       VALUES ($1, 'review', 'slash', 'running', 'o', 'r', 1, 42, 'abc1234', 'review', $2, $3::jsonb)`,
      [workItemId, resourceKey, JSON.stringify({ mode: "review", source: "slash" })],
    );

    try {
      const { surface, controls } = createFakePrSurface(
        { owner: "o", repo: "r", prNumber: 1 },
        {
          mutationBoundary: {
            signal: new AbortController().signal,
            confirmLeaseHeld: () => Promise.resolve(),
            run: (mutation, mutate) =>
              publishOnce({
                fence: fenceForEpoch(null),
                client: pool,
                workItemId,
                operationKey: mutation.operationKey,
                mutationKind: mutation.mutationKind,
                detail: mutation.detail,
                recover: mutation.recover,
                allowsUndefinedResult: mutation.allowsUndefinedResult,
                mutate,
              }),
          },
        },
      );
      const publish = (body: string) =>
        runInOperationIntentFrame("review:publish", () =>
          surface.publishThreadBatch({ body, event: "COMMENT", commitId: "abc1234" }),
        );
      const first = await publish("correctness findings");
      const second = await publish("security findings");
      expect(await publish("correctness findings")).toEqual(first);
      expect(await publish("security findings")).toEqual(second);
      expect(first.reviewId).not.toBe(second.reviewId);
      expect(controls.threadBatches.map((batch) => batch.body)).toEqual([
        "correctness findings",
        "security findings",
      ]);
      const intents = await pool.query<{ operation_key: string; status: string }>(
        "SELECT operation_key, status FROM operation_intents WHERE work_item_id = $1",
        [workItemId],
      );
      expect(intents.rows).toHaveLength(2);
      expect(new Set(intents.rows.map((intent) => intent.operation_key)).size).toBe(2);
      expect(intents.rows.map((intent) => intent.status)).toEqual(["reconciled", "reconciled"]);

      const firstBatch = {
        batchId: "batch-1",
        workItemId,
        specialist: "correctness",
        reviewId: first.reviewId,
        fingerprints: ["fp-1"],
        placements: [
          {
            finding: {
              severity: "P1",
              file: "src/a.ts",
              startLine: 10,
              endLine: 10,
              title: "Missing null check",
              detail: "The payload can be null.",
              fixPrompt: "Guard the payload before dereferencing it.",
            },
            resolvedLine: 10,
            canonicalFingerprint: "fp-1",
            findingId: "f_01J00000000000000000000001",
          },
        ],
      };
      const secondBatch = {
        batchId: "batch-2",
        workItemId,
        specialist: "security",
        reviewId: second.reviewId,
        fingerprints: ["fp-2"],
        placements: [],
      };
      const write = (detail: typeof firstBatch) =>
        createPublishContext(pool, {
          workItemId,
          leaseEpoch: null,
          resourceKey,
          reviewLens: "review",
          step: "inline_review",
          githubId: detail.reviewId,
          detail,
        }).record();

      await write(firstBatch);
      await write(firstBatch);
      await write(secondBatch);

      const result = await pool.query<{ github_id: string; detail: { batches: unknown[] } }>(
        `SELECT github_id, detail
           FROM publish_records
          WHERE resource_key = $1
            AND review_lens = 'review'
            AND step = 'inline_review'`,
        [resourceKey],
      );
      expect(result.rows).toEqual([
        {
          github_id: String(second.reviewId),
          detail: { batches: [firstBatch, secondBatch] },
        },
      ]);
      const context = await loadReviewExecutorPublishContext(
        pool,
        workItemId,
        resourceKey,
        "review",
      );
      expect(context.publishState.inlineReviewIds).toEqual([first.reviewId, second.reviewId]);
      expect(context.publishState.threadCallCount).toBe(2);
      expect(context.resumedPlacements).toEqual([
        {
          kind: "resumed",
          source: "correctness",
          placement: {
            finding: firstBatch.placements[0]?.finding,
            inlineLine: 10,
            inlinePosted: true,
          },
          findingId: "f_01J00000000000000000000001",
          reviewId: first.reviewId,
        },
      ]);
    } finally {
      await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
    }
  });

  it.each([true, false])(
    "retries an incomplete check lookup without remutation, observed match: %s",
    async (matched) => {
      const workItemId = randomUUID();
      const resourceKey = `integration/check-lookup-${randomUUID()}#1`;
      const operationKey = "review:check-lookup";
      const token = `fake-check-lookup-${workItemId}`;
      const client = appAuth.installationOctokit(token);
      const originalList = client.rest.checks.listForRef;
      let incomplete = true;
      const { surface, controls } = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
      await pool.query(
        `INSERT INTO agent_work_items
           (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
         VALUES ($1, 'review', 'slash', 'running', 'o', 'r', 1, 42, 'abc1234', 'review', $2, '{"mode":"review","source":"slash"}')`,
        [workItemId, resourceKey],
      );
      try {
        await intentRepository.persistOperationIntent(pool, {
          workItemId,
          operationKey,
          mutationKind: "github.pr_surface.startReviewCheck",
          detail: {
            __mutating: true,
            surfaceMethod: "startReviewCheck",
            headSha: "abc1234",
            externalId: workItemId,
          },
        });
        const mutate = vi.fn(() => surface.startReviewCheck("abc1234", workItemId));
        const check = await mutate();
        const exact = {
          id: check.id,
          name: "PR Agent Review",
          head_sha: "abc1234",
          external_id: workItemId,
          html_url: check.url,
        };
        const rows = Array.from(
          { length: CHECK_RUNS_MAX_PAGES * CHECK_RUNS_PAGE_SIZE },
          (_, index) => ({
            ...exact,
            id: index + 100,
            external_id: `other-${index}`,
          }),
        );
        if (matched) rows[CHECK_RUNS_PAGE_SIZE] = exact;
        const list = vi.fn(async (request: { url?: string; page?: number }) => {
          const parsed = request.url == null ? null : new URL(request.url).searchParams.get("page");
          const page = typeof request.page === "number" ? request.page : Number(parsed ?? "1");
          const checkRuns = incomplete
            ? rows.slice((page - 1) * CHECK_RUNS_PAGE_SIZE, page * CHECK_RUNS_PAGE_SIZE)
            : [exact];
          const more = incomplete && page * CHECK_RUNS_PAGE_SIZE < rows.length;
          return {
            status: 200,
            url: request.url,
            headers: {
              link: more
                ? `<https://api.github.com/repos/o/r/commits/abc1234/check-runs?page=${page + 1}>; rel="next"`
                : "",
            },
            data: {
              total_count: incomplete ? rows.length : checkRuns.length,
              check_runs: checkRuns,
            },
          };
        });
        Object.assign(list, { endpoint: originalList.endpoint });
        Object.assign(client.rest.checks, { listForRef: list });
        const recoverySurface = {
          ...surface,
          findReviewCheck: (headSha: string, externalId: string) =>
            findReviewCheckRunByName(token, "o", "r", headSha, "PR Agent Review", externalId),
        };
        const params = {
          client: pool,
          workItemId,
          operationKey,
          mutationKind: "github.pr_surface.startReviewCheck",
          fence: fenceForEpoch(null),
          mutate,
          recover: (intent: intentRepository.OperationIntentRow) =>
            recoverPrSurfaceMutation(recoverySurface, intent),
        };
        const failure = await publishOnce(params).catch((error: unknown) => error);
        expect(failure).toMatchObject({
          code: "operation_intent.recovery_failed",
          cause: { code: "github.review_check_lookup_incomplete" },
        });
        expect(retryDispositionFor(failure)).toBe("transient");
        const unknown = await intentRepository.getOperationIntent(pool, workItemId, operationKey);
        expect(unknown?.detail.unknownResolution).toBeUndefined();
        expect(unknown?.detail.__result).toBeUndefined();
        expect(await getWorkItem(pool, workItemId)).toMatchObject({ status: "running" });
        expect(mutate).toHaveBeenCalledTimes(1);

        incomplete = false;
        expect(await publishOnce(params)).toEqual(check);
        await recordReviewCheckRun(pool, {
          workItemId,
          resourceKey,
          reviewLens: "review",
          githubId: check.id,
          detail: { headSha: "abc1234", externalId: workItemId },
        });
        await surface.finishReviewCheck({
          checkRunId: check.id,
          conclusion: "success",
          summary: "Recovered.",
        });
        const reads = list.mock.calls.length;
        const effects = controls.events.length;
        expect(await publishOnce(params)).toEqual(check);
        expect(list).toHaveBeenCalledTimes(reads);
        expect(controls.events).toHaveLength(effects);
        expect(mutate).toHaveBeenCalledTimes(1);
        expect(controls.events.filter((event) => event.kind === "startReviewCheck")).toHaveLength(
          1,
        );
        expect(controls.events).toContainEqual({
          kind: "finishReviewCheck",
          checkRunId: check.id,
          conclusion: "success",
        });
        expect(
          await intentRepository.getOperationIntent(pool, workItemId, operationKey),
        ).toMatchObject({
          status: "reconciled",
          detail: { __result: check },
        });
      } finally {
        Object.assign(client.rest.checks, { listForRef: originalList });
        await pool.query("DELETE FROM publish_records WHERE resource_key = $1", [resourceKey]);
        await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
      }
    },
  );

  it.each([
    "setAcknowledgementReaction",
    "setReviewCommitStatus",
    "setLabels",
    "finishReviewCheck",
    "replyAt",
    "handled stash error",
    "published summary",
  ] as const)(
    "resolves %s after landed mutation and missing stash, then replays quietly",
    async (method) => {
      const workItemId = randomUUID();
      const resourceKey = `integration/unknown-${randomUUID()}#1`;
      const cfg = makeTestConfig();
      const info = vi.spyOn(evlog, "logInfo");
      const failureLog = vi.spyOn(evlog, "logError");
      const boss = new PgBoss({ connectionString: cfg.runtime.databaseUrl });
      vi.spyOn(boss, "send").mockResolvedValue(randomUUID());
      vi.spyOn(boss, "findJobs").mockResolvedValue([]);
      vi.spyOn(appAuth, "mintInstallationAuth").mockResolvedValue({
        type: "token",
        tokenType: "installation",
        token: "fake-integration-token",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        installationId: 42,
        permissions: {},
        repositorySelection: "all",
      });
      vi.spyOn(appAuth, "getAppBotIdentity").mockResolvedValue({
        userId: 999,
        login: "pr-agent[bot]",
      });
      const { surface, controls } = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
      controls.setHeadSha("abc1234");
      controls.setProgressComment(REVIEW_SUMMARY_SENTINEL, "Review in progress", 70);
      vi.spyOn(surfaceFactory, "createPrSurface").mockImplementation((params) =>
        isUnfencedSurface(params.mutationBoundary)
          ? surface
          : withPrSurfaceMutationBoundary(surface, params.mutationBoundary),
      );
      const job = {
        id: randomUUID(),
        data: { workItemId },
        retryCount: 0,
        retryLimit: 3,
        startedOn: new Date(),
        expireInSeconds: 3600,
        signal: new AbortController().signal,
      } as JobWithMetadata<ReviewJobData>;
      const spec = {
        cfg,
        pool,
        boss,
        job,
        ...createWorkDefinitions({
          cfg,
          pool,
          boss,
          installationSurface: openInstallationSurface(),
        }).review,
      };
      const originalMethod =
        method === "handled stash error" || method === "published summary" ? "setLabels" : method;
      const execute: DurableJobSpec<"review">["execute"] = async (_item, env) => {
        await runInOperationIntentFrame("integration:crash", async () => {
          switch (originalMethod) {
            case "setAcknowledgementReaction":
              return env.prSurface.setAcknowledgementReaction(
                [{ kind: "pr", prNumber: 1 }],
                "eyes",
              );
            case "setReviewCommitStatus":
              return env.prSurface.setReviewCommitStatus("abc1234", {
                state: "pending",
                description: "original mutation",
              });
            case "setLabels":
              return env.prSurface.setLabels(["original mutation"]);
            case "finishReviewCheck":
              return env.prSurface.finishReviewCheck({
                checkRunId: 42,
                conclusion: "success",
                summary: "original mutation",
              });
            case "replyAt":
              return env.prSurface.replyAt(
                { kind: "prConversation", prNumber: 1 },
                `Original reply ${operationIntentMarker("integration:crash", workItemId)}`,
              );
          }
        });
        return { kind: "completed" };
      };
      await pool.query(
        `INSERT INTO agent_work_items
         (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
       VALUES ($1, 'review', 'slash', 'queued', 'o', 'r', 1, 42, 'abc1234', 'review', $2, '{"mode":"review","source":"slash"}')`,
        [workItemId, resourceKey],
      );
      const check = await surface.startReviewCheck("abc1234", workItemId);
      await recordReviewCheckRun(pool, {
        workItemId,
        resourceKey,
        reviewLens: "review",
        githubId: check.id,
        leaseEpoch: null,
        detail: { status: "in_progress", headSha: "abc1234", externalId: workItemId },
      });
      if (method === "published summary") {
        controls.setProgressComment(REVIEW_SUMMARY_SENTINEL, "Published review", 70);
        await createPublishContext(pool, {
          workItemId,
          resourceKey,
          reviewLens: "review",
          step: "summary_comment",
          githubId: 70,
          leaseEpoch: null,
          detail: { findings: [] },
        }).record();
      }
      const originalNotice = controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body;
      const merge = intentRepository.mergeOperationIntentDetail;
      let stashMissed = false;
      const fault = vi
        .spyOn(intentRepository, "mergeOperationIntentDetail")
        .mockImplementation(async (client, params) => {
          if (
            params.workItemId === workItemId &&
            Object.hasOwn(params.detail, "__result") &&
            !stashMissed
          ) {
            stashMissed = true;
            throw new Error("simulated death before result stash");
          }
          return merge(client, params);
        });
      try {
        if (method === "handled stash error") {
          await expect(
            durableJob.runDurableWorkItem({
              runtime: createDurableRuntime({ installationSurface: openInstallationSurface() }),
              ...spec,
              execute,
            }),
          ).rejects.toMatchObject({
            code: "operation_intent.mutation_outcome_unknown",
          });
          expect(await getWorkItem(pool, workItemId)).toMatchObject({
            status: "queued",
            attemptCount: 0,
          });
          const lease = await pool.query(
            "SELECT work_item_id FROM pr_actor_leases WHERE resource_key = $1",
            [resourceKey],
          );
          expect(lease.rows[0]?.work_item_id).toBeNull();
        } else {
          const acquisition = await acquirePrActorLease(pool, {
            resourceKey,
            workType: "review",
            workItemId,
            holderId: "crashed-integration-worker",
            ttlSeconds: 900,
          });
          expect(acquisition).toEqual({ acquired: true, leaseEpoch: 1 });
          await claimWorkForExecution(pool, workItemId, 1);
          const fenced = withPrSurfaceMutationBoundary(surface, {
            signal: job.signal,
            confirmLeaseHeld: () => Promise.resolve(),
            run: (mutation, mutate) =>
              publishOnce({
                fence: fenceForEpoch(1),
                client: pool,
                workItemId,
                leaseEpoch: 1,
                operationKey: mutation.operationKey,
                mutationKind: mutation.mutationKind,
                detail: mutation.detail,
                mutate,
                recover: mutation.recover,
                allowsUndefinedResult: mutation.allowsUndefinedResult,
              }),
          });
          const item = await getWorkItem(pool, workItemId);
          if (item?.type !== "review") throw new Error("missing review work");
          await expect(
            execute(
              item,
              durableJob.createDurableExecutionContext({
                pool,
                item,
                prSurface: fenced,
                headSha: "abc1234",
                leaseEpoch: 1,
                job,
                beginAttempt: async () => {
                  const result = await beginWorkAttempt(pool, workItemId, 1, 4);
                  if (result.kind !== "started") throw new Error("work not admitted");
                  return { ...result.claim, resumed: true };
                },
                signal: job.signal,
                getClaim: () => undefined,
                getEscalation: () => undefined,
              }),
            ),
          ).rejects.toMatchObject({
            code: "operation_intent.mutation_outcome_unknown",
          });
          expect(await getWorkItem(pool, workItemId)).toMatchObject({
            status: "running",
            attemptCount: 0,
          });
          const lease = await pool.query(
            "SELECT work_item_id FROM pr_actor_leases WHERE resource_key = $1",
            [resourceKey],
          );
          expect(lease.rows[0]?.work_item_id).toBe(workItemId);
          await pool.query(
            "UPDATE pr_actor_leases SET expires_at = now() - interval '1 second' WHERE resource_key = $1",
            [resourceKey],
          );
        }
        fault.mockRestore();
        expect(stashMissed).toBe(true);
        const intents = await pool.query(
          "SELECT operation_key, status, detail FROM operation_intents WHERE work_item_id = $1",
          [workItemId],
        );
        expect(intents.rows).toHaveLength(1);
        expect(intents.rows[0]).toMatchObject({ status: "pending", detail: { __mutating: true } });
        expect(Object.hasOwn(intents.rows[0].detail, "__result")).toBe(false);
        expect(controls.events.filter((event) => event.kind === originalMethod)).toHaveLength(1);

        const attemptCap = cfg.queue.retryLimit + 1;
        await pool.query("UPDATE agent_work_items SET attempt_count = $2 WHERE id = $1", [
          workItemId,
          attemptCap,
        ]);
        await durableJob.runDurableWorkItem({
          runtime: createDurableRuntime({ installationSurface: openInstallationSurface() }),
          ...spec,
          execute,
        });
        expect(info).toHaveBeenCalledWith("agent_work_started", {
          type: "review",
          workItemId,
          resourceKey,
          leaseEpoch: 2,
          executionId: expect.any(String),
          attemptCount: attemptCap,
          installationId: 42,
          owner: "o",
          repo: "r",
          prNumber: 1,
          headSha: "abc1234",
        });
        if (method === "replyAt") {
          expect(info).toHaveBeenCalledWith("agent_work_completed", {
            type: "review",
            workItemId,
            executionId: expect.any(String),
            attemptCount: attemptCap,
            installationId: 42,
            owner: "o",
            repo: "r",
            prNumber: 1,
            headSha: "abc1234",
          });
        } else {
          expect(
            failureLog.mock.calls.map(([event, fields]) => [
              event,
              fields?.errorCode,
              fields?.retryDisposition,
            ]),
          ).toContainEqual([
            "agent_work_failed",
            "operation_intent.mutation_outcome_unknown",
            "terminal",
          ]);
        }
        expect(
          controls.events.filter(
            (event) =>
              event.kind === originalMethod &&
              (event.kind !== "setAcknowledgementReaction" || event.reaction === "eyes") &&
              (event.kind !== "finishReviewCheck" || event.checkRunId === 42),
          ),
        ).toHaveLength(1);
        expect(await getWorkItem(pool, workItemId)).toMatchObject({
          status: method === "replyAt" ? "completed" : "failed",
          attemptCount: attemptCap,
        });
        const epoch = await pool.query(
          "SELECT execution_epoch FROM agent_work_items WHERE id = $1",
          [workItemId],
        );
        expect(Number(epoch.rows[0]?.execution_epoch)).toBe(2);
        const notice = controls.getProgressComment(REVIEW_SUMMARY_SENTINEL);
        if (method === "replyAt" || method === "published summary") {
          expect(notice?.body).toBe(originalNotice);
          if (method === "replyAt") expect(controls.replies).toHaveLength(1);
          expect(controls.events.filter((event) => event.kind === "editComment")).toHaveLength(0);
        } else {
          expect(notice?.body).toContain("/review");
          expect(notice?.body).not.toContain("simulated death");
          expect(parseProgressRevisionState(notice?.body ?? "")).toMatchObject({ revision: 7 });
          expect(
            controls.events.filter((event) => event.kind === "upsertProgressComment"),
          ).toHaveLength(1);
          expect(controls.events.filter((event) => event.kind === "editComment")).toHaveLength(0);
          expect(controls.events).toContainEqual({
            kind: "finishReviewCheck",
            checkRunId: check.id,
            conclusion: "action_required",
          });
        }
        const eventCount = controls.events.length;
        for (let replay = 0; replay < 3; replay++)
          await durableJob.runDurableWorkItem({
            runtime: createDurableRuntime({ installationSurface: openInstallationSurface() }),
            ...spec,
            execute,
          });
        expect(await getWorkItem(pool, workItemId)).toMatchObject({ attemptCount: attemptCap });
        expect(controls.events).toHaveLength(eventCount);
        console.info(
          "budget-survival-evidence",
          JSON.stringify({
            scenario: `recovery_at_cap:${method}`,
            originalMutations: 1,
            status: method === "replyAt" ? "completed" : "failed",
            quietRedeliveries: 3,
          }),
        );
        const outcome = await pool.query(
          "SELECT status, detail FROM operation_intents WHERE work_item_id = $1 AND operation_key = $2",
          [workItemId, intents.rows[0].operation_key],
        );
        if (method === "replyAt") {
          expect(outcome.rows[0]?.status).toBe("reconciled");
          expect(outcome.rows[0]?.detail.__result.commentId).toBeGreaterThan(0);
        } else {
          expect(outcome.rows[0]).toMatchObject({
            status: "outcome_unknown",
            detail: { unknownResolution: "terminal" },
          });
          expect(Object.hasOwn(outcome.rows[0].detail, "__result")).toBe(false);
        }
      } finally {
        vi.restoreAllMocks();
        await pool.query("DELETE FROM pr_actor_leases WHERE resource_key = $1", [resourceKey]);
        await pool.query("DELETE FROM publish_records WHERE resource_key = $1", [resourceKey]);
        await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
      }
    },
  );

  it.each([
    "cached terminal",
    "typed absence",
    "reconciled typed",
    "void ledger",
    "typed ledger outage",
    "provider outage",
    "lookup outage",
    "proven rejection",
  ] as const)("preserves evidence and replay contracts: %s", async (scenario) => {
    const workItemId = randomUUID();
    const resourceKey = `integration/evidence-${randomUUID()}#1`;
    const operationKey = "review:summary:evidence";
    await pool.query(
      `INSERT INTO agent_work_items
         (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
       VALUES ($1, 'review', 'slash', 'running', 'o', 'r', 1, 42, 'abc1234', 'review', $2, '{"mode":"review","source":"slash"}')`,
      [workItemId, resourceKey],
    );
    try {
      const ledger =
        scenario === "void ledger" ||
        scenario === "typed ledger outage" ||
        scenario === "typed absence";
      if (ledger)
        await createPublishContext(pool, {
          workItemId,
          resourceKey,
          reviewLens: "review",
          step: "summary_comment",
          githubId: 90,
          leaseEpoch: null,
          detail: {},
        }).record();
      await intentRepository.persistOperationIntent(pool, {
        workItemId,
        operationKey,
        mutationKind: "review_summary",
        detail: {
          step: "summary_comment",
          resourceKey,
          reviewLens: "review",
          ...(scenario === "proven rejection" ? {} : { __mutating: true }),
        },
      });
      if (scenario === "cached terminal" || scenario === "reconciled typed") {
        await intentRepository.reconcileOperationIntent(pool, {
          workItemId,
          operationKey,
          status: scenario === "cached terminal" ? "outcome_unknown" : "reconciled",
          detail: scenario === "cached terminal" ? { unknownResolution: "terminal" } : {},
        });
      }
      const mutate = vi.fn(async () => ({ commentId: 90 }));
      const recover = vi.fn(
        async (): Promise<
          { kind: "absent" } | { kind: "reconciled"; value: { commentId: number } }
        > => ({ kind: "absent" }),
      );
      const params = {
        client: pool,
        workItemId,
        operationKey,
        mutationKind: "review_summary",
        fence: fenceForEpoch(null),
        mutate,
        recover,
        allowsUndefinedResult: scenario === "void ledger",
      };
      if (
        scenario === "provider outage" ||
        scenario === "typed ledger outage" ||
        scenario === "void ledger"
      ) {
        recover.mockRejectedValueOnce(new Error("temporary observation failure"));
      }
      const lookup = vi.spyOn(publishRecordRepository, "findCompletedPublishRecordId");
      const reconcile = vi.spyOn(intentRepository, "reconcileOperationIntent");
      if (scenario === "lookup outage")
        lookup.mockRejectedValueOnce(new Error("temporary ledger read failure"));
      if (scenario === "proven rejection") {
        mutate.mockRejectedValueOnce(
          Object.assign(new Error("provider rejected before acceptance"), { status: 422 }),
        );
        await expect(
          publishOnce({
            ...params,
            isKnownNoAcceptanceError: () => true,
          }),
        ).rejects.toMatchObject({
          code: "operation_intent.mutation_failed",
        });
        expect(
          (await intentRepository.getOperationIntent(pool, workItemId, operationKey))?.status,
        ).toBe("failed");
        expect(await publishOnce(params)).toEqual({ commentId: 90 });
        expect(mutate).toHaveBeenCalledTimes(2);
      } else if (scenario === "void ledger") {
        expect(await publishOnce(params)).toBeUndefined();
        expect(
          (await intentRepository.getOperationIntent(pool, workItemId, operationKey))?.detail
            .__result,
        ).toBeNull();
      } else {
        const error = await publishOnce(params).catch((failure: unknown) => failure);
        const transient =
          scenario === "provider outage" ||
          scenario === "lookup outage" ||
          scenario === "typed ledger outage";
        expect(error).toMatchObject({
          code:
            scenario === "provider outage"
              ? "operation_intent.recovery_failed"
              : scenario === "lookup outage"
                ? "operation_intent.publish_record_lookup_failed"
                : "operation_intent.mutation_outcome_unknown",
        });
        expect(retryDispositionFor(error)).toBe(transient ? "transient" : "terminal");
        const intent = await intentRepository.getOperationIntent(pool, workItemId, operationKey);
        expect(intent?.detail.__result).toBeUndefined();
        if (transient) {
          expect(intent?.detail.unknownResolution).toBeUndefined();
          recover.mockResolvedValue({ kind: "reconciled", value: { commentId: 90 } });
          expect(await publishOnce(params)).toEqual({ commentId: 90 });
          const readCount = recover.mock.calls.length;
          expect(await publishOnce(params)).toEqual({ commentId: 90 });
          expect(recover).toHaveBeenCalledTimes(readCount);
        } else if (scenario === "cached terminal" || scenario === "typed absence") {
          const readCount = recover.mock.calls.length;
          const lookupCount = lookup.mock.calls.length;
          for (let replay = 0; replay < 2; replay++) {
            const next = await publishOnce(params).catch((failure: unknown) => failure);
            expect(retryDispositionFor(next)).toBe("terminal");
          }
          expect(recover).toHaveBeenCalledTimes(readCount);
          expect(lookup).toHaveBeenCalledTimes(lookupCount);
          if (scenario === "cached terminal") {
            expect(recover).not.toHaveBeenCalled();
            expect(lookup).not.toHaveBeenCalled();
          }
        } else {
          expect(error).toMatchObject({
            message:
              "Reconciled mutation has no stashed result and recover cannot rebuild it; remutate forbidden",
          });
          expect(intent?.status).toBe("reconciled");
          expect(reconcile).not.toHaveBeenCalled();
        }
      }
      if (scenario !== "proven rejection") expect(mutate).not.toHaveBeenCalled();
      expect(
        retryDispositionFor(
          new AppError({
            domain: "operation_intent",
            kind: "mutation_outcome_unknown",
            message: "legacy unknown",
          }),
        ),
      ).toBe("transient");
    } finally {
      vi.restoreAllMocks();
      await pool.query("DELETE FROM publish_records WHERE resource_key = $1", [resourceKey]);
      await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
    }
  });

  it.each(["after the notice", "while the notice is written"] as const)(
    "keeps the review failure notice final against a late progress tick %s",
    async (timing) => {
      const workItemId = randomUUID();
      const resourceKey = `integration/failure-notice-${randomUUID()}#1`;
      const headSha = "abc1234";
      await pool.query(
        `INSERT INTO agent_work_items
           (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
         VALUES ($1, 'review', 'slash', 'running', 'o', 'r', 1, 42, $3, 'review', $2, '{"mode":"review","source":"slash"}')`,
        [workItemId, resourceKey, headSha],
      );
      const lease = await acquirePrActorLease(pool, {
        resourceKey,
        workType: "review",
        workItemId,
        holderId: "m10-test",
        ttlSeconds: 120,
      });
      if (!lease.acquired) throw new Error("lease not acquired");
      const cfg = makeTestConfig();
      const boss = new PgBoss({ connectionString: cfg.runtime.databaseUrl });
      const { surface, controls } = createFakePrSurface(
        { owner: "o", repo: "r", prNumber: 1 },
        { headSha },
      );
      const tick = (progressRevision: 1 | 2) =>
        tickProgressComment({
          pool,
          workItemId,
          resourceKey,
          owner: "o",
          repo: "r",
          prNumber: 1,
          mode: "review",
          headSha,
          source: "slash",
          progressRevision,
          tickState: initialProgressTickState(),
          prSurface: surface,
        });
      try {
        await tick(1);
        const item = await getWorkItem(pool, workItemId);
        if (item?.type !== "review") throw new Error("review item missing");
        const execution = createReviewWorkExecution({
          cfg,
          pool,
          boss,
          installationSurface: openInstallationSurface(),
        });
        const noticeWritten = execution.onTerminalFailure?.(
          item,
          surface,
          new Error("dead"),
          lease.leaseEpoch,
        );
        if (timing === "after the notice") {
          await noticeWritten;
          await tick(2);
        } else {
          await Promise.all([noticeWritten, tick(2)]);
        }
        const comments = (await surface.listConversationComments()).comments.filter((comment) =>
          comment.body.includes(REVIEW_SUMMARY_SENTINEL),
        );
        expect(comments).toHaveLength(1);
        expect(comments[0]?.body).toContain("Review did not finish");
        expect(comments[0]?.body).not.toContain("Recon");
        expect(parseProgressRevisionState(comments[0]?.body ?? "")).toEqual({
          revision: 7,
          workItemId,
        });
        expect(controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body).toBe(comments[0]?.body);
      } finally {
        await pool.query("DELETE FROM pr_actor_leases WHERE resource_key = $1", [resourceKey]);
        await pool.query("DELETE FROM publish_records WHERE resource_key = $1", [resourceKey]);
        await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
      }
    },
  );

  async function insertJudgeWorkItem(resourceKey: string, type: "review" | "triage" = "review") {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO agent_work_items
       (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
     VALUES ($1, $2, 'slash', 'running', 'o', 'r', 1, 42, 'abc1234', $3, $4, '{"mode":"review","source":"slash"}')`,
      [id, type, type === "triage" ? null : "review", resourceKey],
    );
    return id;
  }

  it("Harness Outside Judge: crash-after-accept reconciles once and fails closed on truncated scans", async () => {
    const resourceKey = `harness-judge/crash-${randomUUID().slice(0, 8)}#1`;
    const workItemId = await insertJudgeWorkItem(resourceKey);
    const { surface, controls } = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
    const opKey = "judge:reply";
    const marker = operationIntentMarker(opKey, workItemId);
    const botLogin = await surface.getBotLogin();

    try {
      let crashedOnce = false;
      await expect(
        publishOnce({
          client: pool,
          workItemId,
          operationKey: opKey,
          mutationKind: "reply_comment",
          fence: fenceForEpoch(null),
          detail: { surfaceMethod: "reply_at", operationMarker: marker },
          mutate: async () => {
            await surface.replyAt({ kind: "prConversation", prNumber: 1 }, `judge body\n${marker}`);
            if (!crashedOnce) {
              crashedOnce = true;
              throw Object.assign(new Error("502 after accept"), { status: 502 });
            }
            return { commentId: 999 };
          },
          recover: async () => recoverMarkedConversationReply(surface, marker, botLogin),
        }),
      ).resolves.toEqual({ commentId: expect.any(Number) });
      expect(controls.replies).toHaveLength(1);

      const truncKey = "judge:reply:truncated";
      const truncMarker = operationIntentMarker(truncKey, workItemId);
      const truncatedSurface = {
        ...surface,
        listConversationComments: async () => ({ comments: [], truncated: true }),
      };
      await expect(
        publishOnce({
          client: pool,
          workItemId,
          operationKey: truncKey,
          mutationKind: "reply_comment",
          fence: fenceForEpoch(null),
          detail: { surfaceMethod: "reply_at", operationMarker: truncMarker },
          mutate: async () => {
            await surface.replyAt(
              { kind: "prConversation", prNumber: 1 },
              `truncated body\n${truncMarker}`,
            );
            throw Object.assign(new Error("502 after accept"), { status: 502 });
          },
          recover: async () =>
            recoverMarkedConversationReply(truncatedSurface, truncMarker, botLogin),
        }),
      ).rejects.toMatchObject({
        code: "operation_intent.recovery_failed",
        cause: expect.objectContaining({ code: "github.recovery_scan_truncated" }),
      });
      expect(controls.replies).toHaveLength(2);
    } finally {
      await pool.query("DELETE FROM operation_intents WHERE work_item_id = $1", [workItemId]);
      await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
    }
  });

  it("Harness Outside Judge: consumes triage_preview once a triage_report lands on Postgres", async () => {
    const resourceKey = `harness-judge/preview-${randomUUID().slice(0, 8)}#2`;
    const workItemId = await insertJudgeWorkItem(resourceKey, "triage");
    const ctx = createPublishContext(pool, {
      workItemId,
      resourceKey,
      reviewLens: "triage",
      leaseEpoch: null,
    });

    try {
      await ctx.record({
        step: "triage_preview",
        detail: { headSha: "a".repeat(40), threadRootCommentIds: [1] },
      });
      expect(await ctx.withoutNewer("triage_preview", "triage_report")).not.toBeNull();

      await ctx.record({
        step: "triage_report",
        detail: { headSha: "a".repeat(40), pushOutcome: "not-needed" },
      });
      expect(await ctx.withoutNewer("triage_preview", "triage_report")).toBeNull();
    } finally {
      await pool.query("DELETE FROM publish_records WHERE resource_key = $1", [resourceKey]);
      await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
    }
  });

  it("Harness Outside Judge: Rung 3 save-then-publish avoids LLM rerun on pre-acceptance delivery failure", async () => {
    const resourceKey = `harness-judge/rung3-gap-${randomUUID().slice(0, 8)}#3`;
    const workItemId = await insertJudgeWorkItem(resourceKey);
    const { surface, controls } = createFakePrSurface({ owner: "o", repo: "r", prNumber: 3 });
    const opKey = "judge:ask_reply";
    const marker = operationIntentMarker(opKey, workItemId);
    const botLogin = await surface.getBotLogin();

    const headSha = "a".repeat(40);
    const inputFingerprint = workOutputInputFingerprint({ workItemId, headSha, opKey });
    let llmRuns = 0;
    let attempt = 0;
    const runWithSavedArtifact = async () => {
      attempt += 1;
      await runSaveThenPublish<{ readonly answer: string }, void>({
        client: pool,
        workItemId,
        artifactKind: "ask_reply",
        headSha,
        inputFingerprint,
        fence: fenceForEpoch(null),
        attemptCount: attempt,
        decode: (raw) =>
          isRecord(raw) && typeof raw.answer === "string" && raw.answer.length > 0
            ? { answer: raw.answer }
            : null,
        produce: async () => {
          llmRuns += 1;
          return { kind: "output", output: { answer: `answer-${llmRuns}` } };
        },
        publish: async (output) => {
          await publishOnce({
            client: pool,
            workItemId,
            operationKey: opKey,
            mutationKind: "reply_comment",
            fence: fenceForEpoch(null),
            detail: { surfaceMethod: "reply_at", operationMarker: marker },
            isKnownNoAcceptanceError: (err) =>
              err != null && typeof err === "object" && "status" in err && err.status === 400,
            mutate: async () => {
              if (attempt === 1)
                throw Object.assign(new Error("400 transient pre-accept"), { status: 400 });
              return surface.replyAt(
                { kind: "prConversation", prNumber: 3 },
                `${output.answer}\n${marker}`,
              );
            },
            recover: async () => recoverMarkedConversationReply(surface, marker, botLogin),
          });
        },
      });
    };

    try {
      await expect(runWithSavedArtifact()).rejects.toMatchObject({
        code: "operation_intent.mutation_failed",
      });
      await runWithSavedArtifact();
      expect(controls.replies).toHaveLength(1);
      expect(controls.replies[0]?.body).toContain("answer-1");
      expect(llmRuns).toBe(1);
      const remainingArtifacts = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM work_output_artifacts WHERE work_item_id = $1",
        [workItemId],
      );
      expect(Number(remainingArtifacts.rows[0]?.count ?? 0)).toBe(0);
      console.log(
        "harness-judge-rung3",
        JSON.stringify({
          executor: "ask/description/verification/review",
          githubWrites: controls.replies.length,
          llmRuns,
          expectedWithRung3: 1,
        }),
      );
    } finally {
      await pool.query("DELETE FROM work_output_artifacts WHERE work_item_id = $1", [workItemId]);
      await pool.query("DELETE FROM operation_intents WHERE work_item_id = $1", [workItemId]);
      await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
    }
  });

  it("publishes receipt-backed verification thread closure once across retries on Postgres", async () => {
    const resourceKey = `integration/verif-fixed-${randomUUID().slice(0, 8)}#41`;
    const workItemId = randomUUID();
    const headSha = "c".repeat(40);
    await pool.query(
      `INSERT INTO agent_work_items
         (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
       VALUES ($1, 'verification', 'auto', 'running', 'o', 'r', 41, 42, $3, NULL, $2, '{"triggerKind":"push"}')`,
      [workItemId, resourceKey, headSha],
    );
    const { surface, controls } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 41 },
      { headSha },
    );
    const resolutionByRootCommentId = new Map([
      [701, { threadNodeId: "PRRT_701", isResolved: false }],
    ]);
    controls.setThreads(new Map(resolutionByRootCommentId));
    controls.setReviewComments([
      {
        id: 701,
        inReplyToId: null,
        pullRequestReviewId: null,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        authorAssociation: null,
        authorType: "Bot",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        body: "**P1** · **Missing guard**",
        path: "src/app.ts",
        line: 12,
        originalLine: 12,
        htmlUrl: "",
      },
    ]);
    const params = {
      pool,
      workItemId,
      resourceKey,
      installationId: 42,
      prSurface: surface,
      owner: "o",
      repo: "r",
      prNumber: 41,
      headSha,
      inventory: [
        {
          rootCommentId: 701,
          findingId: legacyFindingId("PRRT_701"),
          lens: "review" as const,
          path: "src/app.ts",
          line: 12,
          severity: "P1" as const,
          titleSnippet: "P1 · Missing guard",
          humanReplies: [],
          threadUrl: "https://github.test/pr/41#discussion_r701",
        },
      ],
      resolutionByRootCommentId,
      payload: {
        verdicts: [
          {
            verdict: "fixed" as const,
            threadRootCommentId: 701,
            commitSha: headSha.slice(0, 7),
            evidence: "Guard added in src/app.ts",
          },
        ],
      },
      changedFilePaths: ["src/app.ts"],
      changedMembershipComplete: true,
      policyResult: { kind: "absent" as const },
      leaseEpoch: null,
    };

    try {
      const first = await publishVerification(params);
      expect(first.degradation).toEqual([]);
      expect(
        controls.events.filter((event) => event.kind === "resolveInlineReviewThread"),
      ).toHaveLength(1);

      const ledger = await loadVerificationThreadLedger(pool, { resourceKey });
      expect(ledger.threads["701"]).toMatchObject({
        lastVerdict: "fixed",
        lastHeadSha: headSha,
        terminal: true,
      });

      const publishRows = await pool.query<{ step: string; status: string }>(
        "SELECT step, status FROM publish_records WHERE work_item_id = $1 AND review_lens = 'verification'",
        [workItemId],
      );
      expect(publishRows.rows).toContainEqual({
        step: "verification_thread_actions",
        status: "completed",
      });

      const eventsAfterFirst = controls.events.length;
      const second = await publishVerification(params);
      expect(second.degradation).toEqual([]);
      expect(controls.events).toHaveLength(eventsAfterFirst);
    } finally {
      await pool.query("DELETE FROM operation_intents WHERE work_item_id = $1", [workItemId]);
      await pool.query("DELETE FROM publish_records WHERE resource_key = $1", [resourceKey]);
      await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
    }
  });

  it("degrades verification thread closure on thread_resolution_denied and records terminal receipt on Postgres", async () => {
    const resourceKey = `integration/verif-denied-${randomUUID().slice(0, 8)}#42`;
    const workItemId = randomUUID();
    const headSha = "d".repeat(40);
    await pool.query(
      `INSERT INTO agent_work_items
         (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
       VALUES ($1, 'verification', 'auto', 'running', 'o', 'r', 42, 42, $3, NULL, $2, '{"triggerKind":"push"}')`,
      [workItemId, resourceKey, headSha],
    );
    const { surface, controls } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 42 },
      { headSha },
    );
    const resolutionByRootCommentId = new Map([
      [702, { threadNodeId: "PRRT_702", isResolved: false }],
    ]);
    controls.setThreads(new Map(resolutionByRootCommentId));
    controls.setReviewComments([
      {
        id: 702,
        inReplyToId: null,
        pullRequestReviewId: null,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        authorAssociation: null,
        authorType: "Bot",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        body: "**P1** · **Missing guard**",
        path: "src/app.ts",
        line: 22,
        originalLine: 22,
        htmlUrl: "",
      },
    ]);
    vi.spyOn(surface, "resolveInlineReviewThread").mockRejectedValue(
      new AppError({
        domain: "github",
        kind: "review_thread_resolution_denied",
        message: "Resource not accessible by integration",
      }),
    );

    try {
      const outcome = await publishVerification({
        pool,
        workItemId,
        resourceKey,
        installationId: 42,
        prSurface: surface,
        owner: "o",
        repo: "r",
        prNumber: 42,
        headSha,
        inventory: [
          {
            rootCommentId: 702,
            findingId: legacyFindingId("PRRT_702"),
            lens: "review" as const,
            path: "src/app.ts",
            line: 22,
            severity: "P1" as const,
            titleSnippet: "P1 · Missing guard",
            humanReplies: [],
            threadUrl: "https://github.test/pr/42#discussion_r702",
          },
        ],
        resolutionByRootCommentId,
        payload: {
          verdicts: [
            {
              verdict: "fixed" as const,
              threadRootCommentId: 702,
              commitSha: headSha.slice(0, 7),
              evidence: "Guard added in src/app.ts",
            },
          ],
        },
        changedFilePaths: ["src/app.ts"],
        changedMembershipComplete: true,
        policyResult: { kind: "absent" as const },
        leaseEpoch: null,
      });
      expect(outcome.degradation).toEqual(["thread_resolution_denied"]);
      expect(outcome.resolutionDeniedRootCommentIds).toEqual([702]);

      const ledger = await loadVerificationThreadLedger(pool, { resourceKey });
      expect(ledger.threads["702"]).toMatchObject({
        lastVerdict: "fixed",
        lastHeadSha: headSha,
        terminal: true,
      });
      expect(
        controls.events.filter(
          (event) => event.kind === "editReviewComment" || event.kind === "replyAt",
        ).length,
      ).toBeGreaterThan(0);
    } finally {
      vi.restoreAllMocks();
      await pool.query("DELETE FROM operation_intents WHERE work_item_id = $1", [workItemId]);
      await pool.query("DELETE FROM publish_records WHERE resource_key = $1", [resourceKey]);
      await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
    }
  });
});

describe.skipIf(!hasDatabase)("Rung 3 save-then-publish stage (integration)", () => {
  let pool: Pool;
  const cfg = makeTestConfig({ models: { model: "test-model" } });
  const fakeBoss = {
    send: vi.fn().mockResolvedValue("boss-job-id"),
    sendDebounced: vi.fn().mockResolvedValue("boss-job-id"),
    findJobs: vi.fn().mockResolvedValue([]),
  } as unknown as PgBoss;
  const installationSurface = {
    botIdentity: async () => ({ login: "pr-agent[bot]", userId: 1 }),
    token: async () => ({
      token: "test-token",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
    create: async () => {
      throw new Error("unexpected installationSurface.create");
    },
    preflight: async () => {
      throw new Error("unexpected installationSurface.preflight");
    },
  } as unknown as InstallationSurface;

  beforeAll(async () => {
    pool = integrationPool();
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function insertWorkItem(params: {
    readonly id: string;
    readonly type: WorkType;
    readonly resourceKey: string;
    readonly headSha: string;
    readonly reviewLens?: "review" | null;
  }) {
    await pool.query(
      `INSERT INTO agent_work_items
         (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
       VALUES ($1, $2, 'slash', 'running', 'o', 'r', 7, 1, $3, $4, $5, '{}'::jsonb)`,
      [
        params.id,
        params.type,
        params.headSha,
        params.reviewLens ?? (params.type === "review" ? "review" : null),
        params.resourceKey,
      ],
    );
  }

  async function cleanupWorkItem(workItemId: string, resourceKey: string) {
    await pool.query("DELETE FROM work_output_artifacts WHERE work_item_id = $1", [workItemId]);
    await pool.query("DELETE FROM operation_intents WHERE work_item_id = $1", [workItemId]);
    await pool.query("DELETE FROM publish_records WHERE work_item_id = $1 OR resource_key = $2", [
      workItemId,
      resourceKey,
    ]);
    await pool.query("DELETE FROM pr_actor_leases WHERE resource_key = $1", [resourceKey]);
    await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
  }

  async function artifactCount(workItemId: string): Promise<number> {
    const res = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM work_output_artifacts WHERE work_item_id = $1",
      [workItemId],
    );
    return Number(res.rows[0]?.count ?? 0);
  }

  function makeView(headSha: string) {
    const workspace = mockLocalPrWorkspace("/tmp/fake-repo", {
      changedFiles: [{ path: "src/app.ts", status: "modified" }],
    });
    return {
      agentCwd: "/tmp/fake-repo",
      workspace,
      preflight: {
        headSha,
        files: [{ filename: "src/app.ts", status: "modified", additions: 4, deletions: 1 }],
        truncated: false,
      },
      lease: { release: async () => undefined },
    };
  }

  function makeEnv(params: {
    readonly item:
      | ReturnType<typeof makeAskWorkItem>
      | ReturnType<typeof makeDescriptionWorkItem>
      | ReturnType<typeof makeVerificationWorkItem>
      | ReturnType<typeof makeReviewWorkItem>
      | ReturnType<typeof makeTriageWorkItem>;
    readonly prSurface: ReturnType<typeof createFakePrSurface>["surface"];
    readonly headSha: string;
    readonly leaseEpoch: number | null;
    readonly attemptCount: number;
    readonly escalation?: EscalationPlan;
  }) {
    const claim = mockWorkClaim({ attemptCount: params.attemptCount });
    const base = createDurableExecutionContext({
      pool,
      item: params.item,
      prSurface: params.prSurface,
      headSha: params.headSha,
      leaseEpoch: params.leaseEpoch,
      signal: new AbortController().signal,
      job: { ...makeDurableJobMetadata(), retryCount: params.attemptCount - 1 },
      beginAttempt: async () => claim,
      getClaim: () => claim,
      getEscalation: () => params.escalation,
    });
    return {
      ...base,
      withAdmittedRepositoryView: async <T>(
        _opts: Parameters<typeof base.withAdmittedRepositoryView>[0],
        fn: Parameters<typeof base.withAdmittedRepositoryView<T>>[1],
      ) => fn(makeView(params.headSha) as never),
      shouldAbortPublish: async () => false,
    };
  }

  it("ask executor probe: resends saved artifact on pre-acceptance delivery failure with llmRuns === 1", async () => {
    const headSha = "a".repeat(40);
    const id = randomUUID();
    const resourceKey = `rung3/ask-${id.slice(0, 8)}#7`;
    await insertWorkItem({ id, type: "ask", resourceKey, headSha });
    const item = makeAskWorkItem({
      id,
      owner: "o",
      repo: "r",
      prNumber: 7,
      resourceKey,
      headSha,
    });
    const { surface, controls } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 7 },
      { headSha },
    );
    let replyAttempt = 0;
    const baseReplyAt = surface.replyAt.bind(surface);
    surface.replyAt = async (target, body) => {
      replyAttempt += 1;
      if (replyAttempt === 1) {
        throw Object.assign(new Error("400 transient pre-accept"), { status: 400 });
      }
      return baseReplyAt(target, body);
    };

    let llmRuns = 0;
    vi.spyOn(askRunModule, "runAskRun").mockImplementation(async () => {
      llmRuns += 1;
      return {
        answer: `Ask answer from run ${llmRuns}`,
        replied: false,
        lastAssistant: {} as never,
        usage: {
          input: 10,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 20,
          estimated: false,
        },
      };
    });

    const execution = createAskWorkExecution({ cfg, pool, boss: fakeBoss, installationSurface });
    const runAttempt = (attemptCount: number) =>
      execution.execute(
        item,
        makeEnv({ item, prSurface: surface, headSha, leaseEpoch: null, attemptCount }),
      );

    try {
      await expect(runAttempt(1)).rejects.toMatchObject({
        code: "operation_intent.mutation_failed",
      });
      expect(llmRuns).toBe(1);
      expect(await artifactCount(id)).toBe(1);

      const second = await runAttempt(2);
      expect(second).toMatchObject({ kind: "completed" });
      expect(llmRuns).toBe(1);
      expect(controls.replies).toHaveLength(1);
      expect(controls.replies[0]?.body).toContain("Ask answer from run 1");
      expect(await artifactCount(id)).toBe(0);
    } finally {
      await cleanupWorkItem(id, resourceKey);
    }
  });

  it("description executor probe: resends saved artifact on pre-acceptance delivery failure with llmRuns === 1", async () => {
    const headSha = "b".repeat(40);
    const id = randomUUID();
    const resourceKey = `rung3/desc-${id.slice(0, 8)}#7`;
    await insertWorkItem({ id, type: "description", resourceKey, headSha });
    const lease = await acquirePrActorLease(pool, {
      resourceKey,
      workType: "description",
      workItemId: id,
      holderId: "holder-desc",
      ttlSeconds: 60,
    });
    expect(lease.acquired).toBe(true);
    if (!lease.acquired) return;

    const item = makeDescriptionWorkItem({
      id,
      owner: "o",
      repo: "r",
      prNumber: 7,
      resourceKey,
      headSha,
      source: "slash",
    });
    const { surface } = createFakePrSurface({ owner: "o", repo: "r", prNumber: 7 }, { headSha });
    let updateAttempt = 0;
    const updateBodies: string[] = [];
    const baseUpdate = surface.updatePullRequest.bind(surface);
    surface.updatePullRequest = async (input, marker) => {
      updateAttempt += 1;
      if (updateAttempt === 1) {
        throw Object.assign(new Error("400 transient pre-accept"), { status: 400 });
      }
      if (input.body) updateBodies.push(input.body);
      return baseUpdate(input, marker);
    };

    let llmRuns = 0;
    vi.spyOn(descriptionRunModule, "runFullPrDescription").mockImplementation(async () => {
      llmRuns += 1;
      return {
        lastAssistant: {} as never,
        published: false,
        publishSuperseded: false,
        mapMode: "omit",
        payload: {
          title: "Add durable artifact persistence",
          type: ["Enhancement"],
          description: `Saved description from run ${llmRuns}.`,
        },
      };
    });

    const execution = createDescriptionWorkExecution({
      cfg,
      pool,
      boss: fakeBoss,
      installationSurface,
    });
    const runAttempt = (attemptCount: number) =>
      execution.execute(
        item,
        makeEnv({ item, prSurface: surface, headSha, leaseEpoch: lease.leaseEpoch, attemptCount }),
      );

    try {
      await expect(runAttempt(1)).rejects.toMatchObject({
        code: "operation_intent.mutation_failed",
      });
      expect(llmRuns).toBe(1);
      expect(await artifactCount(id)).toBe(1);

      const second = await runAttempt(2);
      expect(second).toMatchObject({
        kind: "completed",
        completion: expect.objectContaining({ kind: "description", outcome: "published" }),
      });
      expect(llmRuns).toBe(1);
      expect(updateBodies).toHaveLength(1);
      expect(updateBodies[0]).toContain("Saved description from run 1.");
      expect(await artifactCount(id)).toBe(0);
    } finally {
      await cleanupWorkItem(id, resourceKey);
    }
  });

  it("verification executor probe: resends saved artifact on pre-acceptance delivery failure with llmRuns === 1", async () => {
    const headSha = "c".repeat(40);
    const id = randomUUID();
    const resourceKey = `rung3/verify-${id.slice(0, 8)}#7`;
    await insertWorkItem({ id, type: "verification", resourceKey, headSha });
    const lease = await acquirePrActorLease(pool, {
      resourceKey,
      workType: "verification",
      workItemId: id,
      holderId: "holder-verify",
      ttlSeconds: 60,
    });
    expect(lease.acquired).toBe(true);
    if (!lease.acquired) return;

    const item = makeVerificationWorkItem({
      id,
      owner: "o",
      repo: "r",
      prNumber: 7,
      resourceKey,
      headSha,
      source: "slash",
    });
    const { surface, controls } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 7 },
      { headSha },
    );
    controls.setPushedCommits([{ sha: headSha, subject: "fix finding" }]);
    controls.setPullRequestReviews([
      {
        id: 88,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: "PR Agent Review",
        commitId: headSha,
        state: "COMMENTED",
        htmlUrl: "https://github.com/o/r/pull/7#pullrequestreview-88",
      },
    ]);
    controls.setReviewComments([
      {
        id: 500,
        inReplyToId: null,
        pullRequestReviewId: 88,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: `<!-- pr-agent:finding v=1 id=f_01ARZ3NDEKTSV4RRFFQ69G5FAV lens=correctness sev=P1 -->\n**[P1]** Fix null check`,
        path: "src/app.ts",
        line: 10,
        originalLine: 10,
        htmlUrl: "https://github.com/o/r/pull/7#discussion_r500",
      },
    ]);
    controls.setThreads(
      new Map([
        [
          500,
          {
            threadNodeId: "PRRT_1",
            rootCommentId: 500,
            isResolved: false,
            isOutdated: false,
            diffSide: "RIGHT",
            path: "src/app.ts",
            line: 10,
            startLine: null,
            originalLine: 10,
            originalStartLine: null,
            commentsComplete: true,
            comments: [
              {
                databaseId: 500,
                authorLogin: "pr-agent[bot]",
                body: `<!-- pr-agent:finding v=1 id=f_01ARZ3NDEKTSV4RRFFQ69G5FAV lens=correctness sev=P1 -->\n**[P1]** Fix null check`,
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
                url: "https://github.com/o/r/pull/7#discussion_r500",
              },
            ],
          },
        ],
      ]),
    );
    await pool.query(
      `INSERT INTO publish_records (id, work_item_id, resource_key, review_lens, step, github_id, status, detail)
       VALUES ($1, $2, $3, 'review', 'inline_review', '88', 'completed', '{"reviewIds":[88]}'::jsonb)`,
      [randomUUID(), id, resourceKey],
    );

    let replyAttempt = 0;
    const baseReplyAt = surface.replyAt.bind(surface);
    surface.replyAt = async (target, body) => {
      replyAttempt += 1;
      if (replyAttempt === 1) {
        throw Object.assign(new Error("400 transient pre-accept"), { status: 400 });
      }
      return baseReplyAt(target, body);
    };

    let llmRuns = 0;
    vi.spyOn(verificationRunModule, "runVerification").mockImplementation(async () => {
      llmRuns += 1;
      return {
        lastAssistant: {} as never,
        submitted: true,
        payload: {
          verdicts: [
            {
              threadRootCommentId: 500,
              verdict: "skipped",
              reason: `Still open in run ${llmRuns}`,
            },
          ],
        },
      };
    });

    const execution = createVerificationWorkExecution({
      cfg,
      pool,
      boss: fakeBoss,
      installationSurface,
    });
    const runAttempt = (attemptCount: number) =>
      execution.execute(
        item,
        makeEnv({ item, prSurface: surface, headSha, leaseEpoch: lease.leaseEpoch, attemptCount }),
      );

    try {
      await expect(runAttempt(1)).rejects.toMatchObject({
        code: "operation_intent.mutation_failed",
      });
      expect(llmRuns).toBe(1);
      expect(await artifactCount(id)).toBe(1);

      const second = await runAttempt(2);
      expect(second).toMatchObject({ kind: "completed" });
      expect(llmRuns).toBe(1);
      expect(controls.replies).toHaveLength(1);
      expect(controls.replies[0]?.body).toContain("Still open in run 1");
      expect(await artifactCount(id)).toBe(0);
    } finally {
      await cleanupWorkItem(id, resourceKey);
    }
  });

  it("review executor probe: resends saved review_summary artifact on pre-acceptance delivery failure with llmRuns === 1", async () => {
    const headSha = "d".repeat(40);
    const id = randomUUID();
    const resourceKey = `rung3/review-${id.slice(0, 8)}#7`;
    await insertWorkItem({ id, type: "review", resourceKey, headSha, reviewLens: "review" });
    const lease = await acquirePrActorLease(pool, {
      resourceKey,
      workType: "review",
      workItemId: id,
      holderId: "holder-review",
      ttlSeconds: 60,
    });
    expect(lease.acquired).toBe(true);
    if (!lease.acquired) return;

    const item = makeReviewWorkItem({
      id,
      owner: "o",
      repo: "r",
      prNumber: 7,
      resourceKey,
      headSha,
      reviewLens: "review",
      source: "slash",
    });
    const { surface } = createFakePrSurface({ owner: "o", repo: "r", prNumber: 7 }, { headSha });
    let summaryUpsertCalls = 0;
    const baseUpsert = surface.upsertProgressComment.bind(surface);
    surface.upsertProgressComment = async (body, sentinel, hintId) => {
      summaryUpsertCalls += 1;
      if (summaryUpsertCalls === 1) {
        throw Object.assign(new Error("400 transient pre-accept"), { status: 400 });
      }
      return baseUpsert(body, sentinel, hintId);
    };

    let llmRuns = 0;
    vi.spyOn(orchestratorRunModule, "runOrchestratedPrReview").mockImplementation(async () => {
      llmRuns += 1;
      const payload = reviewPayloadFromFindings([]);
      const ledger = createFindingLedger();
      return {
        lastAssistant: {} as never,
        published: true,
        publishAttempts: 0,
        publishStepCount: 1,
        publishSuperseded: false,
        coverage: { kind: "full" },
        publicationPlan: {
          payload,
          ledger,
          coverage: { kind: "full" },
        },
      };
    });

    const execution = createReviewWorkExecution({
      cfg,
      pool,
      boss: fakeBoss,
      installationSurface,
    });
    const runAttempt = (attemptCount: number) =>
      execution.execute(
        item,
        makeEnv({ item, prSurface: surface, headSha, leaseEpoch: lease.leaseEpoch, attemptCount }),
      );

    try {
      await expect(runAttempt(1)).rejects.toThrow("400 transient pre-accept");
      expect(llmRuns).toBe(1);
      expect(await artifactCount(id)).toBe(1);
      const pendingVerdict = await getVerdictProjection(pool, {
        workItemId: id,
        projectionKind: "review_verdict",
        fence: fenceForEpoch(lease.leaseEpoch),
      });
      expect(pendingVerdict?.verdictStatus).toBe("pending");

      const second = await runAttempt(2);
      expect(second).toMatchObject({ kind: "completed" });
      expect(llmRuns).toBe(1);
      expect(summaryUpsertCalls).toBe(2);
      expect(await artifactCount(id)).toBe(0);
      const projectedVerdict = await getVerdictProjection(pool, {
        workItemId: id,
        projectionKind: "review_verdict",
        fence: fenceForEpoch(lease.leaseEpoch),
      });
      expect(projectedVerdict?.verdictStatus).toBe("projected");
    } finally {
      await cleanupWorkItem(id, resourceKey);
    }
  });

  it("fault-injection matrix: crash-at-every-step, stale head, lease takeover, and tampered payload", async () => {
    const head1 = "1".repeat(40);
    const head2 = "2".repeat(40);
    const id = randomUUID();
    const resourceKey = `rung3/faults-${id.slice(0, 8)}#9`;
    await insertWorkItem({ id, type: "description", resourceKey, headSha: head1 });
    const lease1 = await acquirePrActorLease(pool, {
      resourceKey,
      workType: "description",
      workItemId: id,
      holderId: "worker-A",
      ttlSeconds: 60,
    });
    expect(lease1.acquired).toBe(true);
    if (!lease1.acquired) return;

    const { surface, controls } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 9 },
      { headSha: head1 },
    );
    const botLogin = await surface.getBotLogin();

    try {
      let crashBeforeSaveRuns = 0;
      const fp1 = workOutputInputFingerprint({ case: "crash-before-save", headSha: head1 });
      await expect(
        runSaveThenPublish<{ readonly text: string }, void>({
          client: pool,
          workItemId: id,
          artifactKind: "description_payload",
          headSha: head1,
          inputFingerprint: fp1,
          fence: fenceForEpoch(lease1.leaseEpoch),
          attemptCount: 1,
          decode: (raw) =>
            isRecord(raw) && typeof raw.text === "string" ? { text: raw.text } : null,
          produce: async () => {
            crashBeforeSaveRuns += 1;
            throw new Error("crash before save");
          },
          publish: async () => undefined,
        }),
      ).rejects.toThrow("crash before save");
      expect(crashBeforeSaveRuns).toBe(1);
      expect(await artifactCount(id)).toBe(0);

      let afterSaveRuns = 0;
      let publishCalls = 0;
      const fp2 = workOutputInputFingerprint({ case: "crash-after-save", headSha: head1 });
      await expect(
        runSaveThenPublish<{ readonly text: string }, void>({
          client: pool,
          workItemId: id,
          artifactKind: "description_payload",
          headSha: head1,
          inputFingerprint: fp2,
          fence: fenceForEpoch(lease1.leaseEpoch),
          attemptCount: 1,
          decode: (raw) =>
            isRecord(raw) && typeof raw.text === "string" ? { text: raw.text } : null,
          produce: async () => {
            afterSaveRuns += 1;
            return { kind: "output", output: { text: "saved-output" } };
          },
          publish: async () => {
            publishCalls += 1;
            throw new Error("crash before github write");
          },
        }),
      ).rejects.toThrow("crash before github write");
      expect(afterSaveRuns).toBe(1);
      expect(await artifactCount(id)).toBe(1);

      let reusedFromArtifact = false;
      await runSaveThenPublish<{ readonly text: string }, void>({
        client: pool,
        workItemId: id,
        artifactKind: "description_payload",
        headSha: head1,
        inputFingerprint: fp2,
        fence: fenceForEpoch(lease1.leaseEpoch),
        attemptCount: 2,
        decode: (raw) =>
          isRecord(raw) && typeof raw.text === "string" ? { text: raw.text } : null,
        produce: async () => {
          afterSaveRuns += 1;
          return { kind: "output", output: { text: "should-not-run" } };
        },
        publish: async (output, meta) => {
          reusedFromArtifact = meta.fromArtifact;
          expect(output.text).toBe("saved-output");
          publishCalls += 1;
        },
      });
      expect(afterSaveRuns).toBe(1);
      expect(publishCalls).toBe(2);
      expect(reusedFromArtifact).toBe(true);
      expect(await artifactCount(id)).toBe(0);

      const opKey = "fault:crash-after-accept";
      const marker = operationIntentMarker(opKey, id);
      const fp3 = workOutputInputFingerprint({ case: "crash-after-accept", headSha: head1 });
      let acceptRuns = 0;
      await expect(
        runSaveThenPublish<{ readonly text: string }, void>({
          client: pool,
          workItemId: id,
          artifactKind: "description_payload",
          headSha: head1,
          inputFingerprint: fp3,
          fence: fenceForEpoch(lease1.leaseEpoch),
          attemptCount: 1,
          decode: (raw) =>
            isRecord(raw) && typeof raw.text === "string" ? { text: raw.text } : null,
          produce: async () => {
            acceptRuns += 1;
            return { kind: "output", output: { text: "accepted-once" } };
          },
          publish: async (output) => {
            await publishOnce({
              client: pool,
              workItemId: id,
              operationKey: opKey,
              mutationKind: "reply_comment",
              leaseEpoch: lease1.leaseEpoch,
              fence: fenceForEpoch(lease1.leaseEpoch),
              detail: { operationMarker: marker },
              mutate: async () => {
                await surface.replyAt(
                  { kind: "prConversation", prNumber: 9 },
                  `${output.text}\n${marker}`,
                );
                throw Object.assign(new Error("502 after accept"), { status: 502 });
              },
            });
          },
        }),
      ).rejects.toMatchObject({ code: "operation_intent.mutation_outcome_unknown" });
      expect(acceptRuns).toBe(1);
      expect(controls.replies).toHaveLength(1);
      expect(await artifactCount(id)).toBe(1);

      await runSaveThenPublish<{ readonly text: string }, void>({
        client: pool,
        workItemId: id,
        artifactKind: "description_payload",
        headSha: head1,
        inputFingerprint: fp3,
        fence: fenceForEpoch(lease1.leaseEpoch),
        attemptCount: 2,
        decode: (raw) =>
          isRecord(raw) && typeof raw.text === "string" ? { text: raw.text } : null,
        produce: async () => {
          acceptRuns += 1;
          return { kind: "output", output: { text: "must-not-rerun" } };
        },
        publish: async (output) => {
          await publishOnce({
            client: pool,
            workItemId: id,
            operationKey: opKey,
            mutationKind: "reply_comment",
            leaseEpoch: lease1.leaseEpoch,
            fence: fenceForEpoch(lease1.leaseEpoch),
            detail: { operationMarker: marker },
            mutate: async () => {
              throw new Error("must reconcile instead of re-mutating");
            },
            recover: async () => recoverMarkedConversationReply(surface, marker, botLogin),
          });
          expect(output.text).toBe("accepted-once");
        },
      });
      expect(acceptRuns).toBe(1);
      expect(controls.replies).toHaveLength(1);
      expect(await artifactCount(id)).toBe(0);

      const fpHead1 = workOutputInputFingerprint({ case: "stale-head", headSha: head1 });
      const fpHead2 = workOutputInputFingerprint({ case: "stale-head", headSha: head2 });
      await saveWorkOutputArtifact(pool, {
        workItemId: id,
        artifactKind: "description_payload",
        headSha: head1,
        inputFingerprint: fpHead1,
        payload: { text: "stale-head-1" },
        fence: fenceForEpoch(lease1.leaseEpoch),
        attemptCount: 1,
      });
      let head2Runs = 0;
      let publishedText = "";
      await runSaveThenPublish<{ readonly text: string }, void>({
        client: pool,
        workItemId: id,
        artifactKind: "description_payload",
        headSha: head2,
        inputFingerprint: fpHead2,
        fence: fenceForEpoch(lease1.leaseEpoch),
        attemptCount: 2,
        decode: (raw) =>
          isRecord(raw) && typeof raw.text === "string" ? { text: raw.text } : null,
        produce: async () => {
          head2Runs += 1;
          return { kind: "output", output: { text: "fresh-head-2" } };
        },
        publish: async (output) => {
          publishedText = output.text;
        },
      });
      expect(head2Runs).toBe(1);
      expect(publishedText).toBe("fresh-head-2");

      const fpTamper = workOutputInputFingerprint({ case: "tamper", headSha: head2 });
      await saveWorkOutputArtifact(pool, {
        workItemId: id,
        artifactKind: "description_payload",
        headSha: head2,
        inputFingerprint: fpTamper,
        payload: { text: "original" },
        fence: fenceForEpoch(lease1.leaseEpoch),
        attemptCount: 1,
      });
      await pool.query(
        `UPDATE work_output_artifacts SET envelope = '{"text":"tampered"}' WHERE work_item_id = $1`,
        [id],
      );
      let tamperRuns = 0;
      let tamperPublished = "";
      await runSaveThenPublish<{ readonly text: string }, void>({
        client: pool,
        workItemId: id,
        artifactKind: "description_payload",
        headSha: head2,
        inputFingerprint: fpTamper,
        fence: fenceForEpoch(lease1.leaseEpoch),
        attemptCount: 2,
        decode: (raw) =>
          isRecord(raw) && typeof raw.text === "string" ? { text: raw.text } : null,
        produce: async () => {
          tamperRuns += 1;
          return { kind: "output", output: { text: "recomputed-after-tamper" } };
        },
        publish: async (output) => {
          tamperPublished = output.text;
        },
      });
      expect(tamperRuns).toBe(1);
      expect(tamperPublished).toBe("recomputed-after-tamper");

      await saveWorkOutputArtifact(pool, {
        workItemId: id,
        artifactKind: "description_payload",
        headSha: head2,
        inputFingerprint: fpHead2,
        payload: { text: "worker-A-artifact" },
        fence: fenceForEpoch(lease1.leaseEpoch),
        attemptCount: 1,
      });
      await pool.query(
        "UPDATE pr_actor_leases SET expires_at = now() - interval '1 second' WHERE resource_key = $1",
        [resourceKey],
      );
      const lease2 = await acquirePrActorLease(pool, {
        resourceKey,
        workType: "description",
        workItemId: id,
        holderId: "worker-B",
        ttlSeconds: 60,
      });
      expect(lease2.acquired).toBe(true);
      if (!lease2.acquired) return;
      expect(lease2.leaseEpoch).toBeGreaterThan(lease1.leaseEpoch);

      await saveWorkOutputArtifact(pool, {
        workItemId: id,
        artifactKind: "description_payload",
        headSha: head2,
        inputFingerprint: fpHead2,
        payload: { text: "worker-B-artifact" },
        fence: fenceForEpoch(lease2.leaseEpoch),
        attemptCount: 2,
      });

      await expect(
        getWorkOutputArtifact(pool, {
          workItemId: id,
          artifactKind: "description_payload",
          fence: fenceForEpoch(lease1.leaseEpoch),
        }),
      ).rejects.toMatchObject({ code: "agent_work.pr_actor_lease_lost" });

      await expect(
        saveWorkOutputArtifact(pool, {
          workItemId: id,
          artifactKind: "description_payload",
          headSha: head2,
          inputFingerprint: fpHead2,
          payload: { text: "stale-worker-A-overwrite" },
          fence: fenceForEpoch(lease1.leaseEpoch),
          attemptCount: 1,
        }),
      ).rejects.toMatchObject({ code: "agent_work.pr_actor_lease_lost" });

      const activeRow = await getWorkOutputArtifact(pool, {
        workItemId: id,
        artifactKind: "description_payload",
        fence: fenceForEpoch(lease2.leaseEpoch),
      });
      expect(activeRow?.envelope).toContain("worker-B-artifact");
    } finally {
      await cleanupWorkItem(id, resourceKey);
    }
  });

  it("redacts outbound secrets before persisting work_output_artifacts rows", async () => {
    const headSha = "e".repeat(40);
    const id = randomUUID();
    const resourceKey = `rung3/redact-${id.slice(0, 8)}#11`;
    await insertWorkItem({ id, type: "description", resourceKey, headSha });
    const lease = await acquirePrActorLease(pool, {
      resourceKey,
      workType: "description",
      workItemId: id,
      holderId: "holder-redact",
      ttlSeconds: 60,
    });
    expect(lease.acquired).toBe(true);
    if (!lease.acquired) return;

    const leakedToken = "ghp_1234567890abcdefghijklmnopqrstuvwxyz1234";
    try {
      await saveWorkOutputArtifact(pool, {
        workItemId: id,
        artifactKind: "description_payload",
        headSha,
        inputFingerprint: workOutputInputFingerprint({ id, headSha }),
        payload: {
          payload: {
            title: "Redact test",
            type: ["Enhancement"],
            description: `Token ${leakedToken} must not be persisted`,
          },
          nested: { policyBody: `Bearer ${leakedToken}` },
        },
        fence: fenceForEpoch(lease.leaseEpoch),
        attemptCount: 1,
      });
      const row = await getWorkOutputArtifact(pool, {
        workItemId: id,
        artifactKind: "description_payload",
        fence: fenceForEpoch(lease.leaseEpoch),
      });
      expect(row).not.toBeNull();
      expect(row?.envelope).not.toContain(leakedToken);
      expect(row?.envelope).toContain("[redacted]");
    } finally {
      await cleanupWorkItem(id, resourceKey);
    }
  });

  it("verification executor probe: replays saved 11-finding artifact when attempt 2 retry escalation narrows inventory", async () => {
    const headSha = "f".repeat(40);
    const id = randomUUID();
    const resourceKey = `rung3/verify-esc-${id.slice(0, 8)}#12`;
    await insertWorkItem({ id, type: "verification", resourceKey, headSha });
    const lease = await acquirePrActorLease(pool, {
      resourceKey,
      workType: "verification",
      workItemId: id,
      holderId: "holder-verify-esc",
      ttlSeconds: 60,
    });
    expect(lease.acquired).toBe(true);
    if (!lease.acquired) return;

    const item = makeVerificationWorkItem({
      id,
      owner: "o",
      repo: "r",
      prNumber: 12,
      resourceKey,
      headSha,
      source: "slash",
    });
    const { surface, controls } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 12 },
      { headSha },
    );
    controls.setPushedCommits([{ sha: headSha, subject: "update" }]);
    controls.setPullRequestReviews([
      {
        id: 99,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: "PR Agent Review",
        commitId: headSha,
        state: "COMMENTED",
        htmlUrl: "https://github.com/o/r/pull/12#pullrequestreview-99",
      },
    ]);
    const alphabet = "0123456789ABCDEFGHJKMNPQRS";
    const commentIds = Array.from({ length: 11 }, (_, idx) => 600 + idx);
    controls.setReviewComments(
      commentIds.map((commentId, idx) => ({
        id: commentId,
        inReplyToId: null,
        pullRequestReviewId: 99,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: `<!-- pr-agent:finding v=1 id=f_${alphabet[idx]}1ARZ3NDEKTSV4RRFFQ69G5FAV lens=correctness sev=P1 -->\n**[P1]** Finding ${idx}`,
        path: "src/app.ts",
        line: 10 + idx,
        originalLine: 10 + idx,
        htmlUrl: `https://github.com/o/r/pull/12#discussion_r${commentId}`,
      })),
    );
    controls.setThreads(
      new Map(
        commentIds.map((commentId, idx) => [
          commentId,
          {
            threadNodeId: `PRRT_${commentId}`,
            rootCommentId: commentId,
            isResolved: false,
            isOutdated: false,
            diffSide: "RIGHT",
            path: "src/app.ts",
            line: 10 + idx,
            startLine: null,
            originalLine: 10 + idx,
            originalStartLine: null,
            commentsComplete: true,
            comments: [
              {
                databaseId: commentId,
                authorLogin: "pr-agent[bot]",
                body: `<!-- pr-agent:finding v=1 id=f_${alphabet[idx]}1ARZ3NDEKTSV4RRFFQ69G5FAV lens=correctness sev=P1 -->\n**[P1]** Finding ${idx}`,
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
                url: `https://github.com/o/r/pull/12#discussion_r${commentId}`,
              },
            ],
          },
        ]),
      ),
    );
    await pool.query(
      `INSERT INTO publish_records (id, work_item_id, resource_key, review_lens, step, github_id, status, detail)
       VALUES ($1, $2, $3, 'review', 'inline_review', '99', 'completed', '{"reviewIds":[99]}'::jsonb)`,
      [randomUUID(), id, resourceKey],
    );

    let replyAttempt = 0;
    const baseReplyAt = surface.replyAt.bind(surface);
    surface.replyAt = async (target, body) => {
      replyAttempt += 1;
      if (replyAttempt === 1) {
        throw Object.assign(new Error("400 transient pre-accept"), { status: 400 });
      }
      return baseReplyAt(target, body);
    };

    let llmRuns = 0;
    vi.spyOn(verificationRunModule, "runVerification").mockImplementation(async () => {
      llmRuns += 1;
      return {
        lastAssistant: {} as never,
        submitted: true,
        payload: {
          verdicts: commentIds.map((commentId) => ({
            threadRootCommentId: commentId,
            verdict: "skipped" as const,
            reason: `Still open in run ${llmRuns}`,
          })),
        },
      };
    });

    const execution = createVerificationWorkExecution({
      cfg,
      pool,
      boss: fakeBoss,
      installationSurface,
    });

    try {
      await expect(
        execution.execute(
          item,
          makeEnv({
            item,
            prSurface: surface,
            headSha,
            leaseEpoch: lease.leaseEpoch,
            attemptCount: 1,
          }),
        ),
      ).rejects.toMatchObject({ code: "operation_intent.mutation_failed" });
      expect(llmRuns).toBe(1);
      expect(await artifactCount(id)).toBe(1);

      const second = await execution.execute(
        item,
        makeEnv({
          item,
          prSurface: surface,
          headSha,
          leaseEpoch: lease.leaseEpoch,
          attemptCount: 2,
          escalation: escalationForAttempt(2, cfg),
        }),
      );
      expect(second).toMatchObject({
        kind: "completed",
        completion: expect.objectContaining({
          kind: "verification",
          outcome: "published",
          inventoryNarrowed: false,
        }),
      });
      expect(llmRuns).toBe(1);
      expect(controls.replies).toHaveLength(11);
      expect(await artifactCount(id)).toBe(0);
    } finally {
      await cleanupWorkItem(id, resourceKey);
    }
  });

  it("review executor probe: replays saved review_summary with workspace renames, deleted paths, and declared duplicate cleanup", async () => {
    const headSha = "e".repeat(40);
    const id = randomUUID();
    const resourceKey = `rung3/review-inv-${id.slice(0, 8)}#13`;
    await insertWorkItem({ id, type: "review", resourceKey, headSha });
    const lease = await acquirePrActorLease(pool, {
      resourceKey,
      workType: "review",
      workItemId: id,
      holderId: "holder-review-inv",
      ttlSeconds: 60,
    });
    expect(lease.acquired).toBe(true);
    if (!lease.acquired) return;

    const item = makeReviewWorkItem({
      id,
      owner: "o",
      repo: "r",
      prNumber: 13,
      resourceKey,
      headSha,
      reviewLens: "review",
      source: "slash",
    });
    const { surface, controls } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 13 },
      { headSha },
    );
    const canonicalId = "f_01ARZ3NDEKTSV4RRFFQ69G5FAV" as FindingId;
    const duplicateId = "f_01ARZ3NDEKTSV4RRFFQ69G5FAW" as FindingId;
    const deletedId = "f_01ARZ3NDEKTSV4RRFFQ69G5FAX" as FindingId;
    controls.setPullRequestReviews([
      {
        id: 101,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: "PR Agent Review",
        commitId: headSha,
        state: "COMMENTED",
        htmlUrl: "https://github.com/o/r/pull/13#pullrequestreview-101",
      },
    ]);
    controls.setReviewComments([
      {
        id: 701,
        inReplyToId: null,
        pullRequestReviewId: 101,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: `<!-- pr-agent:finding v=1 id=${canonicalId} lens=correctness sev=P1 -->\n**P1** · **Canonical finding**\n\nBody`,
        path: "src/old.ts",
        line: 10,
        originalLine: 10,
        htmlUrl: "https://github.com/o/r/pull/13#discussion_r701",
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: 702,
        inReplyToId: null,
        pullRequestReviewId: 101,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: `<!-- pr-agent:finding v=1 id=${duplicateId} lens=correctness sev=P1 -->\n**P1** · **Duplicate finding**\n\nBody`,
        path: "src/old.ts",
        line: 11,
        originalLine: 11,
        htmlUrl: "https://github.com/o/r/pull/13#discussion_r702",
        createdAt: "2026-01-01T00:01:00Z",
      },
      {
        id: 703,
        inReplyToId: null,
        pullRequestReviewId: 101,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: `<!-- pr-agent:finding v=1 id=${deletedId} lens=correctness sev=P2 -->\n**P2** · **Deleted file finding**\n\nBody`,
        path: "src/gone.ts",
        line: 5,
        originalLine: 5,
        htmlUrl: "https://github.com/o/r/pull/13#discussion_r703",
        createdAt: "2026-01-01T00:02:00Z",
      },
    ]);
    controls.setThreads(
      new Map([
        [701, { threadNodeId: "PRRT_canon", isResolved: false }],
        [702, { threadNodeId: "PRRT_dup", isResolved: false }],
        [703, { threadNodeId: "PRRT_del", isResolved: false }],
      ]),
    );

    let summaryBody = "";
    const baseUpsert = surface.upsertProgressComment.bind(surface);
    surface.upsertProgressComment = async (body, sentinel, hintId) => {
      summaryBody = body;
      return baseUpsert(body, sentinel, hintId);
    };
    await saveWorkOutputArtifact(pool, {
      workItemId: id,
      artifactKind: "review_summary",
      headSha,
      inputFingerprint: reviewSummaryArtifactInputFingerprint({
        workItemId: id,
        headSha,
        reviewLens: "review",
      }),
      payload: {
        payload: reviewPayloadFromFindings([]),
        ledger: createFindingLedger(),
        coverage: { kind: "full" },
        policyUnavailable: false,
        renames: [["src/old.ts", "src/new.ts"]],
        deletedPaths: ["src/gone.ts"],
        declaredDuplicateGroups: [[canonicalId, duplicateId]],
        startedAtMs: Date.now() - 42_000,
      },
      fence: fenceForEpoch(lease.leaseEpoch),
      attemptCount: 1,
    });

    const orchSpy = vi.spyOn(orchestratorRunModule, "runOrchestratedPrReview");
    const execution = createReviewWorkExecution({
      cfg,
      pool,
      boss: fakeBoss,
      installationSurface,
    });

    try {
      const result = await execution.execute(
        item,
        makeEnv({
          item,
          prSurface: surface,
          headSha,
          leaseEpoch: lease.leaseEpoch,
          attemptCount: 2,
        }),
      );
      expect(result).toMatchObject({ kind: "completed" });
      expect(orchSpy).not.toHaveBeenCalled();
      expect(summaryBody).toContain("src/new.ts");
      expect(summaryBody).not.toContain("src/old.ts");
      expect(summaryBody).toContain("src/gone.ts");
      expect(summaryBody.toLowerCase()).toContain("deleted");
      expect(
        controls.events.some(
          (event) => event.kind === "resolveInlineReviewThread" && event.threadId === "PRRT_dup",
        ),
      ).toBe(true);
      expect(summaryBody).toMatch(/\b4[2-9]s\b/);
      expect(await artifactCount(id)).toBe(0);
    } finally {
      await cleanupWorkItem(id, resourceKey);
    }
  });

  it("description executor probe: job signal abort after save throws and preserves saved artifact for retry", async () => {
    const headSha = "d".repeat(40);
    const id = randomUUID();
    const resourceKey = `rung3/desc-abort-${id.slice(0, 8)}#14`;
    await insertWorkItem({ id, type: "description", resourceKey, headSha });
    const lease = await acquirePrActorLease(pool, {
      resourceKey,
      workType: "description",
      workItemId: id,
      holderId: "holder-desc-abort",
      ttlSeconds: 60,
    });
    expect(lease.acquired).toBe(true);
    if (!lease.acquired) return;

    const item = makeDescriptionWorkItem({
      id,
      owner: "o",
      repo: "r",
      prNumber: 14,
      resourceKey,
      headSha,
      source: "slash",
    });
    const { surface, controls } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 14 },
      { headSha },
    );
    const controller = new AbortController();
    let llmRuns = 0;
    vi.spyOn(descriptionRunModule, "runFullPrDescription").mockImplementation(async () => {
      llmRuns += 1;
      controller.abort(new Error("job signal aborted"));
      return {
        lastAssistant: {} as never,
        published: false,
        publishSuperseded: false,
        payload: {
          title: "Abort retry title",
          type: ["Enhancement"],
          description: "Saved before signal abort",
        },
        mapMode: "omit",
      };
    });

    const execution = createDescriptionWorkExecution({
      cfg,
      pool,
      boss: fakeBoss,
      installationSurface,
    });
    const firstEnv = {
      ...makeEnv({
        item,
        prSurface: surface,
        headSha,
        leaseEpoch: lease.leaseEpoch,
        attemptCount: 1,
      }),
      signal: controller.signal,
      shouldAbortPublish: async () => controller.signal.aborted,
    };

    try {
      await expect(execution.execute(item, firstEnv)).rejects.toThrow();
      expect(llmRuns).toBe(1);
      expect(controls.events.filter((event) => event.kind === "updatePullRequest")).toHaveLength(0);
      expect(await artifactCount(id)).toBe(1);

      const second = await execution.execute(
        item,
        makeEnv({
          item,
          prSurface: surface,
          headSha,
          leaseEpoch: lease.leaseEpoch,
          attemptCount: 2,
        }),
      );
      expect(second).toMatchObject({
        kind: "completed",
        completion: expect.objectContaining({ kind: "description", outcome: "published" }),
      });
      expect(llmRuns).toBe(1);
      expect(controls.events.filter((event) => event.kind === "updatePullRequest")).toHaveLength(1);
      expect(await artifactCount(id)).toBe(0);
    } finally {
      await cleanupWorkItem(id, resourceKey);
    }
  });

  it("description executor probe: first attempt and replay publish byte-identical redacted title and body", async () => {
    const headSha = "c".repeat(40);
    const id = randomUUID();
    const resourceKey = `rung3/desc-parity-${id.slice(0, 8)}#15`;
    await insertWorkItem({ id, type: "description", resourceKey, headSha });
    const lease = await acquirePrActorLease(pool, {
      resourceKey,
      workType: "description",
      workItemId: id,
      holderId: "holder-desc-parity",
      ttlSeconds: 60,
    });
    expect(lease.acquired).toBe(true);
    if (!lease.acquired) return;

    const item = makeDescriptionWorkItem({
      id,
      owner: "o",
      repo: "r",
      prNumber: 15,
      resourceKey,
      headSha,
      source: "slash",
    });
    const { surface } = createFakePrSurface({ owner: "o", repo: "r", prNumber: 15 }, { headSha });
    const capturedUpdates: Array<{ title?: string; body?: string }> = [];
    const baseUpdate = surface.updatePullRequest.bind(surface);
    surface.updatePullRequest = async (input, marker) => {
      capturedUpdates.push({ title: input.title, body: input.body });
      if (capturedUpdates.length === 1) {
        throw Object.assign(new Error("400 transient pre-accept"), { status: 400 });
      }
      return baseUpdate(input, marker);
    };

    const leakedToken = "ghp_1234567890abcdefghijklmnopqrstuvwxyz1234";
    let llmRuns = 0;
    vi.spyOn(descriptionRunModule, "runFullPrDescription").mockImplementation(async () => {
      llmRuns += 1;
      return {
        lastAssistant: {} as never,
        published: false,
        publishSuperseded: false,
        mapMode: "omit",
        payload: {
          title: `Rotate ${leakedToken} key`,
          type: ["Enhancement"],
          description: `Body with ${leakedToken} secret.`,
        },
      };
    });

    const titleRewriteCfg = {
      ...cfg,
      features: { ...cfg.features, titleRewrite: true },
    };
    const execution = createDescriptionWorkExecution({
      cfg: titleRewriteCfg,
      pool,
      boss: fakeBoss,
      installationSurface,
    });

    try {
      await expect(
        execution.execute(
          item,
          makeEnv({
            item,
            prSurface: surface,
            headSha,
            leaseEpoch: lease.leaseEpoch,
            attemptCount: 1,
          }),
        ),
      ).rejects.toMatchObject({ code: "operation_intent.mutation_failed" });
      expect(llmRuns).toBe(1);

      const second = await execution.execute(
        item,
        makeEnv({
          item,
          prSurface: surface,
          headSha,
          leaseEpoch: lease.leaseEpoch,
          attemptCount: 2,
        }),
      );
      expect(second).toMatchObject({
        kind: "completed",
        completion: expect.objectContaining({ kind: "description", outcome: "published" }),
      });
      expect(llmRuns).toBe(1);
      expect(capturedUpdates).toHaveLength(2);
      expect(capturedUpdates[0]?.title).not.toContain(leakedToken);
      expect(capturedUpdates[0]?.title).toContain("[redacted]");
      expect(capturedUpdates[0]).toEqual(capturedUpdates[1]);
      expect(await artifactCount(id)).toBe(0);
    } finally {
      await cleanupWorkItem(id, resourceKey);
    }
  });

  it("executor kernel: atomic commit rollback, separate publication attempts, and stranded verdict projection recovery", async () => {
    const head1 = "d".repeat(40);
    const idRollback = randomUUID();
    const rkRollback = `kernel/rollback-${idRollback.slice(0, 8)}#101`;
    await insertWorkItem({
      id: idRollback,
      type: "review",
      resourceKey: rkRollback,
      headSha: head1,
    });
    const leaseRollback = await acquirePrActorLease(pool, {
      resourceKey: rkRollback,
      workType: "review",
      workItemId: idRollback,
      holderId: "kernel-it-1",
      ttlSeconds: 60,
    });
    expect(leaseRollback.acquired).toBe(true);
    if (!leaseRollback.acquired) return;

    const decodeBody = (raw: unknown): { readonly body: string } | null => {
      if (typeof raw !== "object" || raw === null || !("body" in raw)) return null;
      return typeof raw.body === "string" ? { body: raw.body } : null;
    };

    try {
      await expect(
        runPhasedExecutor({
          pool,
          workItemId: idRollback,
          artifactKind: "review_summary",
          headSha: head1,
          inputFingerprint: canonicalInputFingerprint({ id: idRollback, headSha: head1 }),
          fence: fenceForEpoch(leaseRollback.leaseEpoch),
          decode: decodeBody,
          produce: async () => ({
            kind: "output",
            output: { body: "must rollback" },
            verdictProjection: {
              projectionKind: "review_verdict",
              resourceKey: rkRollback,
              reviewLens: "review",
              headSha: head1,
              payload: {
                schemaVersion: 1,
                kind: "review_verdict",
                headSha: head1,
                reviewLens: "review",
                outcome: { kind: "published", conclusion: "success", blockingCount: 0 },
                commitStatusEnabled: false,
              },
            },
            commitExtra: async () => {
              throw new Error("simulated atomic commit failure");
            },
          }),
          project: async () => "never",
        }),
      ).rejects.toThrow("simulated atomic commit failure");

      expect(
        await getWorkOutputArtifact(pool, {
          workItemId: idRollback,
          artifactKind: "review_summary",
          fence: fenceForEpoch(leaseRollback.leaseEpoch),
        }),
      ).toBeNull();
      expect(
        await getVerdictProjectionForRecovery(pool, {
          workItemId: idRollback,
          projectionKind: "review_verdict",
        }),
      ).toBeNull();
    } finally {
      await cleanupWorkItem(idRollback, rkRollback);
    }

    const head2 = "e".repeat(40);
    const idRetry = randomUUID();
    const rkRetry = `kernel/retry-${idRetry.slice(0, 8)}#102`;
    await insertWorkItem({ id: idRetry, type: "review", resourceKey: rkRetry, headSha: head2 });
    const leaseRetry = await acquirePrActorLease(pool, {
      resourceKey: rkRetry,
      workType: "review",
      workItemId: idRetry,
      holderId: "kernel-it-2",
      ttlSeconds: 60,
    });
    expect(leaseRetry.acquired).toBe(true);
    if (!leaseRetry.acquired) return;

    try {
      let produceCalls = 0;
      const fp = canonicalInputFingerprint({ id: idRetry, headSha: head2 });
      await expect(
        runPhasedExecutor({
          pool,
          workItemId: idRetry,
          artifactKind: "review_summary",
          headSha: head2,
          inputFingerprint: fp,
          fence: fenceForEpoch(leaseRetry.leaseEpoch),
          verdictProjectionKind: "review_verdict",
          decode: decodeBody,
          produce: async () => {
            produceCalls += 1;
            return {
              kind: "output",
              output: { body: "durable review" },
              verdictProjection: {
                projectionKind: "review_verdict",
                resourceKey: rkRetry,
                reviewLens: "review",
                headSha: head2,
                payload: {
                  schemaVersion: 1,
                  kind: "review_verdict",
                  headSha: head2,
                  reviewLens: "review",
                  outcome: { kind: "published", conclusion: "success", blockingCount: 0 },
                  commitStatusEnabled: false,
                  reviewEvent: { event: "APPROVE", commitId: head2, blockingCount: 0 },
                },
              },
            };
          },
          project: async () => {
            throw new Error("transient github error");
          },
        }),
      ).rejects.toThrow("transient github error");

      const firstArtifact = await getWorkOutputArtifact(pool, {
        workItemId: idRetry,
        artifactKind: "review_summary",
        fence: fenceForEpoch(leaseRetry.leaseEpoch),
      });
      expect(firstArtifact?.attemptCount).toBe(1);

      const meta = await runPhasedExecutor({
        pool,
        workItemId: idRetry,
        artifactKind: "review_summary",
        headSha: head2,
        inputFingerprint: fp,
        fence: fenceForEpoch(leaseRetry.leaseEpoch),
        verdictProjectionKind: "review_verdict",
        decode: decodeBody,
        produce: async () => {
          produceCalls += 1;
          return { kind: "output", output: { body: "should not rerun" } };
        },
        project: async (_output, projectMeta) => projectMeta,
      });
      expect(produceCalls).toBe(1);
      expect(meta.fromArtifact).toBe(true);
      expect(meta.publicationAttempt).toBe(2);

      await pool.query("UPDATE agent_work_items SET status = 'completed' WHERE id = $1", [idRetry]);
      const stranded = await listStrandedPendingVerdictProjections(pool, { limit: 20 });
      expect(stranded.some((row) => row.workItemId === idRetry)).toBe(true);

      const { surface, controls } = createFakePrSurface(
        { owner: "o", repo: "r", prNumber: 102 },
        { headSha: head2 },
      );
      const recovered = await recoverStrandedVerdictProjections({
        cfg,
        pool,
        createPrSurface: async () => surface,
      });
      expect(recovered.projected).toBeGreaterThanOrEqual(1);
      expect(recovered.failed).toBe(0);
      expect(
        controls.events.some(
          (event) => event.kind === "publishThreadBatch" && event.review.event === "APPROVE",
        ),
      ).toBe(true);
      const afterRecovery = await getVerdictProjectionForRecovery(pool, {
        workItemId: idRetry,
        projectionKind: "review_verdict",
      });
      expect(afterRecovery?.verdictStatus).toBe("projected");

      const idSup = randomUUID();
      const idNewer = randomUUID();
      const rkSup = `kernel/sup-${idSup.slice(0, 8)}#103`;
      await insertWorkItem({ id: idSup, type: "review", resourceKey: rkSup, headSha: head2 });
      try {
        const leaseSup = await acquirePrActorLease(pool, {
          resourceKey: rkSup,
          workType: "review",
          workItemId: idSup,
          holderId: "w-sup",
          ttlSeconds: 60,
        });
        expect(leaseSup.acquired).toBe(true);
        if (!leaseSup.acquired) return;
        await runPhasedExecutor({
          pool,
          workItemId: idSup,
          artifactKind: "review_summary",
          headSha: head2,
          inputFingerprint: fp,
          fence: fenceForEpoch(leaseSup.leaseEpoch),
          verdictProjectionKind: "review_verdict",
          decode: decodeBody,
          produce: async () => ({
            kind: "output",
            output: { body: "obsolete" },
            verdictProjection: {
              projectionKind: "review_verdict",
              resourceKey: rkSup,
              reviewLens: "review",
              headSha: head2,
              payload: {
                schemaVersion: 1,
                kind: "review_verdict",
                headSha: head2,
                reviewLens: "review",
                outcome: { kind: "published", conclusion: "success", blockingCount: 0 },
                commitStatusEnabled: false,
                reviewEvent: { event: "APPROVE", commitId: head2, blockingCount: 0 },
              },
            },
          }),
          project: async () => "ok",
        });
        await pool.query("UPDATE agent_work_items SET status = 'completed' WHERE id = $1", [idSup]);
        await insertWorkItem({
          id: idNewer,
          type: "review",
          resourceKey: rkSup,
          headSha: "f".repeat(40),
        });
        let calledSurface = false;
        await recoverStrandedVerdictProjections({
          cfg,
          pool,
          createPrSurface: async () => {
            calledSurface = true;
            return surface;
          },
        });
        expect(calledSurface).toBe(false);
        const supRow = await getVerdictProjectionForRecovery(pool, {
          workItemId: idSup,
          projectionKind: "review_verdict",
        });
        expect(supRow?.verdictStatus).toBe("superseded");
      } finally {
        await cleanupWorkItem(idNewer, rkSup);
        await cleanupWorkItem(idSup, rkSup);
      }
    } finally {
      await cleanupWorkItem(idRetry, rkRetry);
    }
  });

  it("submits the review verdict while the commit status write fails, then backs off", async () => {
    const headSha = "a".repeat(40);
    const workItemId = randomUUID();
    const resourceKey = `kernel/status-${workItemId.slice(0, 8)}#104`;
    const identity = { workItemId, projectionKind: "review_verdict" } as const;
    await insertWorkItem({ id: workItemId, type: "review", resourceKey, headSha });
    try {
      await pool.query("UPDATE agent_work_items SET status = 'completed' WHERE id = $1", [
        workItemId,
      ]);
      await postgresVerdictProjectionStore.upsertVerdictProjection(pool, {
        ...identity,
        resourceKey,
        reviewLens: "review",
        headSha,
        payload: {
          schemaVersion: 1,
          kind: "review_verdict",
          headSha,
          reviewLens: "review",
          outcome: { kind: "published", conclusion: "success", blockingCount: 0 },
          commitStatusEnabled: true,
          reviewEvent: { event: "APPROVE", commitId: headSha, blockingCount: 0 },
        },
        fence: fenceForEpoch(null),
      });
      const { surface, controls } = createFakePrSurface(
        { owner: "o", repo: "r", prNumber: 104 },
        { headSha },
      );
      vi.spyOn(surface, "setReviewCommitStatus").mockRejectedValue(new Error("status refused"));
      let surfaceError: Error | null = null;
      const sweep = () =>
        recoverStrandedVerdictProjections({
          cfg,
          pool,
          createPrSurface: async () => {
            if (surfaceError) throw surfaceError;
            return surface;
          },
        });
      const attemptsAfter = async (ageSeconds: number) => {
        await pool.query(
          "UPDATE verdict_projections SET updated_at = now() - ($2 * interval '1 second') WHERE work_item_id = $1",
          [workItemId, ageSeconds],
        );
        await sweep();
        return (await getVerdictProjectionForRecovery(pool, identity))?.publicationAttempts;
      };
      const reviewsSubmitted = () =>
        controls.events.filter((event) => event.kind === "publishThreadBatch").length;

      await sweep();
      expect(reviewsSubmitted()).toBe(1);
      expect(await getVerdictProjectionForRecovery(pool, identity)).toMatchObject({
        verdictStatus: "pending",
        publicationAttempts: 1,
      });
      expect(await attemptsAfter(90)).toBe(2);
      expect(await attemptsAfter(90)).toBe(2);
      expect(await attemptsAfter(130)).toBe(3);
      expect(reviewsSubmitted()).toBe(1);

      surfaceError = new Error("token mint failed");
      expect(await attemptsAfter(600)).toBe(4);
    } finally {
      await cleanupWorkItem(workItemId, resourceKey);
    }
  });

  it("ask and description executors replay without consuming model beginAttempt and serialize concurrent ask publish on Postgres", async () => {
    const headSha = "9".repeat(40);
    const askId = randomUUID();
    const askResourceKey = `phased/ask-${askId.slice(0, 8)}#201`;
    await insertWorkItem({ id: askId, type: "ask", resourceKey: askResourceKey, headSha });

    const askItem = makeAskWorkItem({
      id: askId,
      owner: "o",
      repo: "r",
      prNumber: 201,
      resourceKey: askResourceKey,
      headSha,
    });
    const { surface: askSurface, controls: askControls } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 201 },
      { headSha },
    );

    let firstEnteredResolve: (() => void) | undefined;
    const firstEntered = new Promise<void>((resolve) => {
      firstEnteredResolve = resolve;
    });
    let allowFinishResolve: (() => void) | undefined;
    const allowFinish = new Promise<void>((resolve) => {
      allowFinishResolve = resolve;
    });
    let replyCalls = 0;
    const baseReplyAt = askSurface.replyAt.bind(askSurface);
    askSurface.replyAt = async (target, body) => {
      replyCalls += 1;
      if (replyCalls === 1) {
        firstEnteredResolve?.();
        await allowFinish;
      }
      return baseReplyAt(target, body);
    };

    vi.spyOn(askRunModule, "runAskRun").mockResolvedValue({
      answer: "Serialized Postgres ask answer.",
      replied: false,
      usage: undefined,
    });

    const askExecution = createAskWorkExecution({
      cfg,
      pool,
      boss: fakeBoss,
      installationSurface,
    });

    try {
      const first = askExecution.execute(
        askItem,
        makeEnv({
          item: askItem,
          prSurface: askSurface,
          headSha,
          leaseEpoch: null,
          attemptCount: 1,
        }),
      );
      await firstEntered;

      const second = askExecution.execute(
        askItem,
        makeEnv({
          item: askItem,
          prSurface: askSurface,
          headSha,
          leaseEpoch: null,
          attemptCount: 2,
        }),
      );

      allowFinishResolve?.();
      await Promise.all([first, second]);
      expect(replyCalls).toBe(1);
      expect(askControls.replies).toHaveLength(1);
    } finally {
      await cleanupWorkItem(askId, askResourceKey);
    }

    const descId = randomUUID();
    const descResourceKey = `phased/desc-${descId.slice(0, 8)}#202`;
    await insertWorkItem({
      id: descId,
      type: "description",
      resourceKey: descResourceKey,
      headSha,
    });
    const descLease = await acquirePrActorLease(pool, {
      resourceKey: descResourceKey,
      workType: "description",
      workItemId: descId,
      holderId: "phased-desc-holder",
      ttlSeconds: 60,
    });
    expect(descLease.acquired).toBe(true);
    if (!descLease.acquired) return;

    const descItem = makeDescriptionWorkItem({
      id: descId,
      owner: "o",
      repo: "r",
      prNumber: 202,
      resourceKey: descResourceKey,
      headSha,
      source: "slash",
    });
    const { surface: descSurface } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 202 },
      { headSha },
    );
    let updateCalls = 0;
    const baseUpdate = descSurface.updatePullRequest.bind(descSurface);
    descSurface.updatePullRequest = async (input, marker) => {
      updateCalls += 1;
      if (updateCalls === 1) {
        throw Object.assign(new Error("transient pre-accept"), { status: 400 });
      }
      return baseUpdate(input, marker);
    };

    vi.spyOn(descriptionRunModule, "runFullPrDescription").mockResolvedValue({
      lastAssistant: {} as never,
      published: false,
      publishSuperseded: false,
      mapMode: "omit",
      payload: {
        title: "Phased description title",
        type: ["Enhancement"],
        description: "- Verifies replay does not consume model beginAttempt.",
      },
    });

    const descExecution = createDescriptionWorkExecution({
      cfg,
      pool,
      boss: fakeBoss,
      installationSurface,
    });
    let beginAttempts = 0;
    const countedEnv = (attemptCount: number) => {
      const base = makeEnv({
        item: descItem,
        prSurface: descSurface,
        headSha,
        leaseEpoch: descLease.leaseEpoch,
        attemptCount,
      });
      return {
        ...base,
        beginAttempt: async () => {
          beginAttempts += 1;
          return base.beginAttempt();
        },
        withAdmittedRepositoryView: async <T>(
          options: Parameters<typeof base.withAdmittedRepositoryView>[0],
          run: Parameters<typeof base.withAdmittedRepositoryView<T>>[1],
        ) => {
          beginAttempts += 1;
          return base.withAdmittedRepositoryView(options, run);
        },
      };
    };

    try {
      await expect(descExecution.execute(descItem, countedEnv(1))).rejects.toThrow();
      expect(beginAttempts).toBe(1);
      const savedAfterFirst = await getWorkOutputArtifact(pool, {
        workItemId: descId,
        artifactKind: "description_payload",
        fence: fenceForEpoch(descLease.leaseEpoch),
      });
      expect(savedAfterFirst?.attemptCount).toBe(1);

      const replayed = await descExecution.execute(descItem, countedEnv(2));
      expect(replayed).toMatchObject({
        kind: "completed",
        completion: expect.objectContaining({ kind: "description", outcome: "published" }),
      });
      expect(beginAttempts).toBe(1);
      expect(updateCalls).toBe(2);
      expect(await artifactCount(descId)).toBe(0);
    } finally {
      await cleanupWorkItem(descId, descResourceKey);
    }
  });

  it("review executor: commits multi-batch plan atomically, recovers mid-project without duplicating batch 1 or rerunning LLM, and projects verdict outbox", async () => {
    const headSha = "f".repeat(40);
    const id = randomUUID();
    const resourceKey = `phased/review-multi-${id.slice(0, 8)}#203`;
    await insertWorkItem({ id, type: "review", resourceKey, headSha, reviewLens: "review" });
    const lease = await acquirePrActorLease(pool, {
      resourceKey,
      workType: "review",
      workItemId: id,
      holderId: "phased-review-holder",
      ttlSeconds: 60,
    });
    expect(lease.acquired).toBe(true);
    if (!lease.acquired) return;

    const item = makeReviewWorkItem({
      id,
      owner: "o",
      repo: "r",
      prNumber: 203,
      resourceKey,
      headSha,
      reviewLens: "review",
      source: "slash",
    });
    const { surface, controls } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 203 },
      { headSha },
    );
    const finding1 = {
      severity: "P1" as const,
      file: "src/a.ts",
      startLine: 10,
      endLine: 10,
      title: "Null dereference in handler",
      detail: "Input payload may be undefined before accessing value.",
      fixPrompt: "Guard input before reading value.",
      confidence: 5,
      category: "bug" as const,
    };
    const finding2 = {
      severity: "P1" as const,
      file: "src/b.ts",
      startLine: 20,
      endLine: 20,
      title: "Missing authz check on delete",
      detail: "Caller ownership is not verified before deleting record.",
      fixPrompt: "Check record owner matches authenticated caller.",
      confidence: 5,
      category: "security" as const,
    };
    const f1Id = "f_01ARZ3NDEKTSV4RRFFQ69G5FB1" as FindingId;
    const f2Id = "f_01ARZ3NDEKTSV4RRFFQ69G5FB2" as FindingId;
    const ledger = {
      ...createFindingLedger(),
      accepted: [
        {
          kind: "posted" as const,
          source: "correctness" as const,
          placement: { finding: finding1, inlineLine: 10, inlinePosted: true },
          findingId: f1Id,
          reviewId: 0,
        },
        {
          kind: "posted" as const,
          source: "security" as const,
          placement: { finding: finding2, inlineLine: 20, inlinePosted: true },
          findingId: f2Id,
          reviewId: 0,
        },
      ],
      postedInlineCount: 2,
      threadCallCount: 2,
    };
    const plannedInlineBatches = [
      {
        batchId: `batch-1-${id.slice(0, 8)}`,
        source: "correctness" as const,
        placements: [
          {
            finding: finding1,
            inlineLine: 10,
            inlinePosted: true as const,
            findingId: f1Id,
          },
        ],
        suppressedCount: 0,
        capDowngraded: 0,
      },
      {
        batchId: `batch-2-${id.slice(0, 8)}`,
        source: "security" as const,
        placements: [
          {
            finding: finding2,
            inlineLine: 20,
            inlinePosted: true as const,
            findingId: f2Id,
          },
        ],
        suppressedCount: 0,
        capDowngraded: 0,
      },
    ];

    let inlineBatchCalls = 0;
    const basePublishThreadBatch = surface.publishThreadBatch.bind(surface);
    surface.publishThreadBatch = async (input) => {
      if (input.comments && input.comments.length > 0) {
        inlineBatchCalls += 1;
        if (inlineBatchCalls === 2) {
          throw Object.assign(new Error("transient 400 on batch 2"), { status: 400 });
        }
      }
      return basePublishThreadBatch(input);
    };

    let llmRuns = 0;
    let produceEventsBeforeReturn = -1;
    vi.spyOn(orchestratorRunModule, "runOrchestratedPrReview").mockImplementation(
      async (params) => {
        expect(params.publicationMode).toBe("plan");
        llmRuns += 1;
        produceEventsBeforeReturn = controls.events.filter(
          (e) => e.kind === "publishThreadBatch" || e.kind === "upsertProgressComment",
        ).length;
        return {
          lastAssistant: {} as never,
          published: true,
          publishAttempts: 0,
          publishStepCount: 3,
          publishSuperseded: false,
          coverage: { kind: "full" },
          publicationPlan: {
            payload: reviewPayloadFromFindings([finding1, finding2]),
            ledger,
            coverage: { kind: "full" },
            plannedInlineBatches,
          },
        };
      },
    );

    const execution = createReviewWorkExecution({
      cfg,
      pool,
      boss: fakeBoss,
      installationSurface,
    });
    let beginAttempts = 0;
    const countedEnv = (attemptCount: number) => {
      const base = makeEnv({
        item,
        prSurface: surface,
        headSha,
        leaseEpoch: lease.leaseEpoch,
        attemptCount,
      });
      return {
        ...base,
        beginAttempt: async () => {
          beginAttempts += 1;
          return base.beginAttempt();
        },
        withAdmittedRepositoryView: async <T>(
          options: Parameters<typeof base.withAdmittedRepositoryView>[0],
          run: Parameters<typeof base.withAdmittedRepositoryView<T>>[1],
        ) => {
          beginAttempts += 1;
          return base.withAdmittedRepositoryView(options, run);
        },
      };
    };

    try {
      await expect(execution.execute(item, countedEnv(1))).rejects.toThrow(
        "transient 400 on batch 2",
      );
      expect(produceEventsBeforeReturn).toBe(0);
      expect(llmRuns).toBe(1);
      expect(beginAttempts).toBe(1);
      expect(inlineBatchCalls).toBe(2);
      expect(await artifactCount(id)).toBe(1);
      const pending = await getVerdictProjection(pool, {
        workItemId: id,
        projectionKind: "review_verdict",
        fence: fenceForEpoch(lease.leaseEpoch),
      });
      expect(pending?.verdictStatus).toBe("pending");

      const replay = await execution.execute(item, countedEnv(2));
      expect(replay).toMatchObject({ kind: "completed" });
      expect(llmRuns).toBe(1);
      expect(beginAttempts).toBe(1);
      expect(inlineBatchCalls).toBe(3);
      expect(await artifactCount(id)).toBe(0);
      const projected = await getVerdictProjection(pool, {
        workItemId: id,
        projectionKind: "review_verdict",
        fence: fenceForEpoch(lease.leaseEpoch),
      });
      expect(projected?.verdictStatus).toBe("projected");
      const finishChecks = controls.events.filter((e) => e.kind === "finishReviewCheck");
      expect(finishChecks.length).toBeGreaterThanOrEqual(1);
    } finally {
      await cleanupWorkItem(id, resourceKey);
    }
  });

  it("refreshes review_verdict to settled success after duplicate cleanup resolves the only P1 blocker", async () => {
    const id = randomUUID();
    const headSha = "8".repeat(40);
    const resourceKey = `phased/dup-settled-${id.slice(0, 8)}#14`;
    await insertWorkItem({ id, type: "review", resourceKey, headSha });
    const lease = await acquirePrActorLease(pool, {
      resourceKey,
      workType: "review",
      workItemId: id,
      holderId: "dup-settled-holder",
      ttlSeconds: 120,
    });
    if (!lease.acquired) throw new Error("expected lease");
    const item = makeReviewWorkItem({
      id,
      owner: "phased",
      repo: `dup-settled-${id.slice(0, 8)}`,
      prNumber: 14,
      resourceKey,
      headSha,
    });
    const { surface, controls } = createFakePrSurface(
      { owner: item.owner, repo: item.repo, prNumber: item.prNumber },
      { headSha },
    );
    const canonicalId = "f_01ARZ3NDEKTSV4RRFFQ69G5FD1" as FindingId;
    const duplicateId = "f_01ARZ3NDEKTSV4RRFFQ69G5FD2" as FindingId;
    const dupFinding = {
      severity: "P1" as const,
      file: "src/dup.ts",
      startLine: 12,
      endLine: 12,
      title: "Duplicate blocking bug",
      detail: "Same defect already tracked by canonical resolved thread.",
      fixPrompt: "No action needed once canonical fix lands.",
      confidence: 5,
      category: "bug" as const,
    };
    controls.setPullRequestReviews([
      {
        id: 101,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: "PR Agent Review",
        commitId: headSha,
        state: "COMMENTED",
        htmlUrl: `https://github.com/${item.owner}/${item.repo}/pull/14#pullrequestreview-101`,
      },
    ]);
    controls.setReviewComments([
      {
        id: 501,
        inReplyToId: null,
        pullRequestReviewId: 101,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: `${renderFindingMarker({ id: canonicalId, severity: "P3", lens: "correctness" })}\nCanonical non-blocking finding`,
        path: "src/dup.ts",
        line: 12,
        originalLine: 12,
        htmlUrl: `https://github.com/${item.owner}/${item.repo}/pull/14#discussion_r501`,
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: 502,
        inReplyToId: null,
        pullRequestReviewId: 101,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: `${renderFindingMarker({ id: duplicateId, severity: "P1", lens: "correctness" })}\nDuplicate blocking bug`,
        path: "src/dup.ts",
        line: 12,
        originalLine: 12,
        htmlUrl: `https://github.com/${item.owner}/${item.repo}/pull/14#discussion_r502`,
        createdAt: "2026-01-01T00:01:00Z",
      },
    ]);
    controls.setThreads(
      new Map([
        [501, { threadNodeId: "PRRT_canonical_1", isResolved: false }],
        [502, { threadNodeId: "PRRT_duplicate_2", isResolved: false }],
      ]),
    );

    const ledger = {
      ...createFindingLedger(),
      accepted: [
        {
          kind: "posted" as const,
          source: "correctness" as const,
          placement: { finding: dupFinding, inlineLine: 12, inlinePosted: true },
          findingId: duplicateId,
          reviewId: 502,
        },
      ],
      postedInlineCount: 1,
      threadCallCount: 1,
    };

    vi.spyOn(orchestratorRunModule, "runOrchestratedPrReview").mockResolvedValueOnce({
      lastAssistant: {} as never,
      published: true,
      publishAttempts: 0,
      publishStepCount: 1,
      publishSuperseded: false,
      coverage: { kind: "full" },
      publicationPlan: {
        payload: reviewPayloadFromFindings([dupFinding]),
        ledger,
        coverage: { kind: "full" },
        declaredDuplicateGroups: [[canonicalId, duplicateId]],
      },
    });

    const execution = createReviewWorkExecution({
      cfg,
      pool,
      boss: fakeBoss,
      installationSurface,
    });

    try {
      const result = await execution.execute(
        item,
        makeEnv({
          item,
          prSurface: surface,
          headSha,
          leaseEpoch: lease.leaseEpoch,
          attemptCount: 1,
        }),
      );
      expect(result).toMatchObject({ kind: "completed" });
      const projected = await getVerdictProjection(pool, {
        workItemId: id,
        projectionKind: "review_verdict",
        fence: fenceForEpoch(lease.leaseEpoch),
      });
      expect(projected?.verdictStatus).toBe("projected");
      expect(projected?.payload).toMatchObject({
        outcome: { kind: "published", conclusion: "success", blockingCount: 0 },
        reviewEvent: { event: "APPROVE", blockingCount: 0 },
      });
      expect(projected?.payload).not.toHaveProperty("provisional");
      const verdictReviews = controls.events.filter((e) => e.kind === "publishThreadBatch");
      expect(verdictReviews).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "publishThreadBatch",
            review: expect.objectContaining({ event: "APPROVE" }),
          }),
        ]),
      );
    } finally {
      await cleanupWorkItem(id, resourceKey);
    }
  });

  it("excludes provisional review_verdict rows from sweep and replays legacy review_summary fingerprints", async () => {
    const id = randomUUID();
    const headSha = "9".repeat(40);
    const resourceKey = `phased/legacy-prov-${id.slice(0, 8)}#15`;
    await insertWorkItem({ id, type: "review", resourceKey, headSha });
    const lease = await acquirePrActorLease(pool, {
      resourceKey,
      workType: "review",
      workItemId: id,
      holderId: "legacy-prov-holder",
      ttlSeconds: 120,
    });
    if (!lease.acquired) throw new Error("expected lease");
    const item = makeReviewWorkItem({
      id,
      owner: "phased",
      repo: `legacy-prov-${id.slice(0, 8)}`,
      prNumber: 15,
      resourceKey,
      headSha,
    });
    const { surface } = createFakePrSurface(
      { owner: item.owner, repo: item.repo, prNumber: item.prNumber },
      { headSha },
    );

    const legacyFp = legacyReviewSummaryArtifactInputFingerprint({
      workItemId: id,
      headSha,
      reviewLens: "review",
    });
    const canonicalFp = reviewSummaryArtifactInputFingerprint({
      workItemId: id,
      headSha,
      reviewLens: "review",
    });
    expect(legacyFp).not.toBe(canonicalFp);

    await saveWorkOutputArtifact(pool, {
      workItemId: id,
      artifactKind: "review_summary",
      headSha,
      inputFingerprint: legacyFp,
      payload: {
        payload: reviewPayloadFromFindings([]),
        ledger: createFindingLedger(),
        coverage: { kind: "full" },
        policyUnavailable: false,
      },
      fence: fenceForEpoch(lease.leaseEpoch),
      attemptCount: cfg.queue.retryLimit + 1,
    });

    await pool.query(
      `INSERT INTO verdict_projections (
         work_item_id, projection_kind, resource_key, review_lens, head_sha,
         verdict_status, payload_hash, payload, lease_epoch, publication_attempts,
         created_at, updated_at
       )
       VALUES ($1, 'review_verdict', $2, 'review', $3, 'pending', repeat('a', 64), $4::jsonb, $5, 0, now() - interval '10 minutes', now() - interval '10 minutes')`,
      [
        id,
        resourceKey,
        headSha,
        JSON.stringify({
          schemaVersion: 1,
          kind: "review_verdict",
          headSha,
          reviewLens: "review",
          outcome: { kind: "published", conclusion: "success", blockingCount: 0 },
          commitStatusEnabled: false,
          provisional: true,
          reviewEvent: { event: "APPROVE", commitId: headSha, blockingCount: 0 },
        }),
        lease.leaseEpoch,
      ],
    );

    await pool.query(`UPDATE agent_work_items SET status = 'completed' WHERE id = $1`, [id]);
    const sweptWhileProvisional = await listStrandedPendingVerdictProjections(pool, {
      limit: 50,
      minAgeSeconds: 0,
    });
    expect(sweptWhileProvisional.some((row) => row.workItemId === id)).toBe(false);

    await pool.query(`UPDATE agent_work_items SET status = 'running' WHERE id = $1`, [id]);
    const orchSpy = vi.spyOn(orchestratorRunModule, "runOrchestratedPrReview");
    const execution = createReviewWorkExecution({
      cfg,
      pool,
      boss: fakeBoss,
      installationSurface,
    });

    try {
      const result = await execution.execute(
        item,
        makeEnv({
          item,
          prSurface: surface,
          headSha,
          leaseEpoch: lease.leaseEpoch,
          attemptCount: 1,
        }),
      );
      expect(result).toMatchObject({ kind: "completed" });
      expect(orchSpy).not.toHaveBeenCalled();
      const projected = await getVerdictProjection(pool, {
        workItemId: id,
        projectionKind: "review_verdict",
        fence: fenceForEpoch(lease.leaseEpoch),
      });
      expect(projected?.verdictStatus).toBe("projected");
      expect(projected?.payload).not.toHaveProperty("provisional");
    } finally {
      await cleanupWorkItem(id, resourceKey);
    }
  });

  it("verification executor: replays saved artifact without consuming model beginAttempt and projects verification_verdict outbox", async () => {
    const headSha = "e".repeat(40);
    const id = randomUUID();
    const resourceKey = `phased/verify-replay-${id.slice(0, 8)}#204`;
    await insertWorkItem({ id, type: "verification", resourceKey, headSha });
    const lease = await acquirePrActorLease(pool, {
      resourceKey,
      workType: "verification",
      workItemId: id,
      holderId: "phased-verify-holder",
      ttlSeconds: 60,
    });
    expect(lease.acquired).toBe(true);
    if (!lease.acquired) return;

    const item = makeVerificationWorkItem({
      id,
      owner: "o",
      repo: "r",
      prNumber: 204,
      resourceKey,
      headSha,
      source: "slash",
    });
    const { surface, controls } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 204 },
      { headSha },
    );
    controls.setPushedCommits([{ sha: headSha, subject: "fix finding" }]);
    controls.setPullRequestReviews([
      {
        id: 89,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: "PR Agent Review",
        commitId: headSha,
        state: "CHANGES_REQUESTED",
        htmlUrl: "https://github.com/o/r/pull/204#pullrequestreview-89",
      },
    ]);
    controls.setReviewComments([
      {
        id: 501,
        inReplyToId: null,
        pullRequestReviewId: 89,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: `<!-- pr-agent:finding v=1 id=f_01ARZ3NDEKTSV4RRFFQ69G5FC1 lens=correctness sev=P1 -->\n**[P1]** Fix null check`,
        path: "src/app.ts",
        line: 10,
        originalLine: 10,
        htmlUrl: "https://github.com/o/r/pull/204#discussion_r501",
      },
    ]);
    controls.setThreads(
      new Map([
        [
          501,
          {
            threadNodeId: "PRRT_501",
            rootCommentId: 501,
            isResolved: false,
            isOutdated: false,
            diffSide: "RIGHT",
            path: "src/app.ts",
            line: 10,
            startLine: null,
            originalLine: 10,
            originalStartLine: null,
            commentsComplete: true,
            comments: [
              {
                databaseId: 501,
                authorLogin: "pr-agent[bot]",
                body: `<!-- pr-agent:finding v=1 id=f_01ARZ3NDEKTSV4RRFFQ69G5FC1 lens=correctness sev=P1 -->\n**[P1]** Fix null check`,
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
                url: "https://github.com/o/r/pull/204#discussion_r501",
              },
            ],
          },
        ],
      ]),
    );
    await pool.query(
      `INSERT INTO publish_records (id, work_item_id, resource_key, review_lens, step, github_id, status, detail)
       VALUES ($1, $2, $3, 'review', 'inline_review', '89', 'completed', '{"reviewIds":[89]}'::jsonb)`,
      [randomUUID(), id, resourceKey],
    );

    let resolveCalls = 0;
    const baseResolve = surface.resolveInlineReviewThread.bind(surface);
    surface.resolveInlineReviewThread = async (threadNodeId) => {
      resolveCalls += 1;
      if (resolveCalls === 1) {
        throw Object.assign(new Error("400 transient pre-accept"), { status: 400 });
      }
      return baseResolve(threadNodeId);
    };

    let llmRuns = 0;
    vi.spyOn(verificationRunModule, "runVerification").mockImplementation(async () => {
      llmRuns += 1;
      return {
        lastAssistant: {} as never,
        submitted: true,
        payload: {
          verdicts: [
            {
              threadRootCommentId: 501,
              verdict: "fixed",
              evidence: "Guard added in commit",
              commitSha: headSha,
            },
          ],
        },
      };
    });

    const execution = createVerificationWorkExecution({
      cfg,
      pool,
      boss: fakeBoss,
      installationSurface,
    });
    let beginAttempts = 0;
    const countedEnv = (attemptCount: number) => {
      const base = makeEnv({
        item,
        prSurface: surface,
        headSha,
        leaseEpoch: lease.leaseEpoch,
        attemptCount,
      });
      let admitted = false;
      const admit = async () => {
        if (!admitted) {
          admitted = true;
          beginAttempts += 1;
        }
        return base.beginAttempt();
      };
      return {
        ...base,
        beginAttempt: admit,
        withAdmittedRepositoryView: async <T>(
          options: Parameters<typeof base.withAdmittedRepositoryView>[0],
          run: Parameters<typeof base.withAdmittedRepositoryView<T>>[1],
        ) => {
          await admit();
          return base.withAdmittedRepositoryView(options, run);
        },
      };
    };

    try {
      await expect(execution.execute(item, countedEnv(1))).rejects.toMatchObject({
        code: "operation_intent.mutation_failed",
      });
      expect(llmRuns).toBe(1);
      expect(beginAttempts).toBe(1);
      expect(await artifactCount(id)).toBe(1);
      const pending = await getVerdictProjection(pool, {
        workItemId: id,
        projectionKind: "verification_verdict",
        fence: fenceForEpoch(lease.leaseEpoch),
      });
      expect(pending?.verdictStatus).toBe("pending");

      const replayed = await execution.execute(item, countedEnv(2));
      expect(replayed).toMatchObject({ kind: "completed" });
      expect(llmRuns).toBe(1);
      expect(beginAttempts).toBe(1);
      expect(await artifactCount(id)).toBe(0);
      const projected = await getVerdictProjection(pool, {
        workItemId: id,
        projectionKind: "verification_verdict",
        fence: fenceForEpoch(lease.leaseEpoch),
      });
      expect(projected?.verdictStatus).toBe("projected");
    } finally {
      await cleanupWorkItem(id, resourceKey);
    }
  });

  it("verification executor: recovers stranded verification_verdict outbox row after crash", async () => {
    const headSha = "9".repeat(40);
    const reviewId = randomUUID();
    const verifyId = randomUUID();
    const resourceKey = `phased/verify-stranded-${verifyId.slice(0, 8)}#205`;
    await insertWorkItem({ id: reviewId, type: "review", resourceKey, headSha });
    await pool.query("UPDATE agent_work_items SET status = 'completed' WHERE id = $1", [reviewId]);
    await pool.query(
      `INSERT INTO publish_records (id, work_item_id, resource_key, review_lens, step, status, github_id, detail)
       VALUES ($1, $2, $3, 'review', 'summary_comment', 'completed', '901', $4::jsonb)`,
      [randomUUID(), reviewId, resourceKey, JSON.stringify({ headSha })],
    );
    await insertWorkItem({ id: verifyId, type: "verification", resourceKey, headSha });
    await pool.query("UPDATE agent_work_items SET status = 'completed' WHERE id = $1", [verifyId]);

    const verdictPayload = buildVerificationVerdictProjectionPayload({
      headSha,
      cfg,
      degradation: [],
    });
    await upsertVerdictProjection(pool, {
      workItemId: verifyId,
      projectionKind: "verification_verdict",
      resourceKey,
      reviewLens: "verification",
      headSha,
      payload: verdictPayload,
      fence: fenceForEpoch(null),
    });
    await pool.query(
      "UPDATE verdict_projections SET updated_at = NOW() - INTERVAL '120 seconds' WHERE work_item_id = $1",
      [verifyId],
    );

    const { surface, controls } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 205 },
      { headSha },
    );

    try {
      const recovered = await recoverStrandedVerdictProjections({
        cfg,
        pool,
        minAgeSeconds: 30,
        createPrSurface: async (core) => (core.id === verifyId ? surface : null),
      });
      expect(recovered.projected).toBeGreaterThanOrEqual(1);
      const row = await getVerdictProjection(pool, {
        workItemId: verifyId,
        projectionKind: "verification_verdict",
        fence: fenceForEpoch(null),
      });
      expect(row?.verdictStatus).toBe("projected");
      expect(controls.events.some((e) => e.kind === "finishReviewCheck")).toBe(true);
    } finally {
      await cleanupWorkItem(verifyId, resourceKey);
      await cleanupWorkItem(reviewId, resourceKey);
    }
  });

  it("sweeps a stranded verification verdict when only review writes are granted", async () => {
    const headSha = "8".repeat(40);
    const reviewId = randomUUID();
    const verifyId = randomUUID();
    const resourceKey = `phased/verify-review-only-${verifyId.slice(0, 8)}#209`;
    await insertWorkItem({ id: reviewId, type: "review", resourceKey, headSha });
    await insertWorkItem({ id: verifyId, type: "verification", resourceKey, headSha });
    await pool.query(
      "UPDATE agent_work_items SET status = 'completed' WHERE id = ANY($1::uuid[])",
      [[reviewId, verifyId]],
    );
    await pool.query(
      `INSERT INTO publish_records (id, work_item_id, resource_key, review_lens, step, status, github_id, detail)
       VALUES ($1, $2, $3, 'review', 'summary_comment', 'completed', '930', $4::jsonb)`,
      [randomUUID(), reviewId, resourceKey, JSON.stringify({ headSha })],
    );
    await upsertVerdictProjection(pool, {
      workItemId: verifyId,
      projectionKind: "verification_verdict",
      resourceKey,
      reviewLens: "verification",
      headSha,
      payload: buildVerificationVerdictProjectionPayload({ headSha, cfg, degradation: [] }),
      fence: fenceForEpoch(null),
    });
    await saveGithubCapabilityObservation(pool, {
      installationId: 1,
      owner: "o",
      repo: "r",
      observation: {
        generation: 1,
        capabilities: {
          checksWrite: "denied",
          statusesWrite: "denied",
          reviewWrite: "available",
        },
      },
    });
    const { surface, controls } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 7 },
      { headSha },
    );
    controls.setPullRequestReviews([
      {
        id: 93,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: "PR Agent Review",
        commitId: headSha,
        state: "CHANGES_REQUESTED",
        htmlUrl: "https://github.com/o/r/pull/7#pullrequestreview-93",
      },
    ]);
    vi.spyOn(productionInstallationSurface, "token").mockResolvedValue({
      token: "synthetic-integration-token",
      expiresAtTs: Date.now() + 60_000,
      ttlMs: 60_000,
    });
    vi.spyOn(productionInstallationSurface, "create").mockResolvedValue(surface);

    try {
      await reconcileStrandedVerdictProjections({ cfg, pool });

      const row = await getVerdictProjection(pool, {
        workItemId: verifyId,
        projectionKind: "verification_verdict",
        fence: fenceForEpoch(null),
      });
      expect(row?.verdictStatus).toBe("projected");
      expect(
        controls.events.some(
          (event) => event.kind === "publishThreadBatch" && event.review.event === "APPROVE",
        ),
      ).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await pool.query(
        "DELETE FROM github_repository_capabilities WHERE installation_id = 1 AND owner = 'o' AND repo = 'r'",
      );
      await cleanupWorkItem(verifyId, resourceKey);
      await cleanupWorkItem(reviewId, resourceKey);
    }
  });

  it("getLatestReviewVerdictState: recognizes summary_comment rows for partial blocking and cross-head carry", async () => {
    const h1 = "1".repeat(40);
    const h2 = "2".repeat(40);
    const w1 = randomUUID();
    const resourceKey = `phased/summary-comment-state-${w1.slice(0, 8)}#206`;
    await insertWorkItem({ id: w1, type: "review", resourceKey, headSha: h1 });
    await pool.query("UPDATE agent_work_items SET status = 'completed' WHERE id = $1", [w1]);

    try {
      await pool.query(
        `INSERT INTO publish_records (id, work_item_id, resource_key, review_lens, step, status, github_id, detail)
         VALUES ($1, $2, $3, 'review', 'summary_comment', 'completed', '910', $4::jsonb)`,
        [randomUUID(), w1, resourceKey, JSON.stringify({ headSha: h1, partialCoverage: true })],
      );
      const partialState = await getLatestReviewVerdictState(pool, resourceKey, h1);
      expect(partialState.outcome).toBe("incomplete");

      await pool.query(
        `UPDATE publish_records SET detail = $2::jsonb
         WHERE work_item_id = $1 AND step = 'summary_comment'`,
        [w1, JSON.stringify({ headSha: h1 })],
      );
      const carried = await getLatestReviewVerdictState(pool, resourceKey, h2, {
        allowCrossHeadCarry: true,
      });
      expect(carried.outcome).toBe("complete_published");
      expect(carried.carriedFromHeadSha).toBe(h1);
    } finally {
      await cleanupWorkItem(w1, resourceKey);
    }
  });

  it("verification executor: persists denied resolution ids before deferred verdict recovery and approves on sweep", async () => {
    const headSha = "c".repeat(40);
    const reviewId = randomUUID();
    const verifyId = randomUUID();
    const resourceKey = `phased/verify-denied-recover-${verifyId.slice(0, 8)}#207`;
    await insertWorkItem({ id: reviewId, type: "review", resourceKey, headSha });
    await pool.query("UPDATE agent_work_items SET status = 'completed' WHERE id = $1", [reviewId]);
    await pool.query(
      `INSERT INTO publish_records (id, work_item_id, resource_key, review_lens, step, status, github_id, detail)
       VALUES ($1, $2, $3, 'review', 'summary_comment', 'completed', '920', $4::jsonb)`,
      [randomUUID(), reviewId, resourceKey, JSON.stringify({ headSha })],
    );

    await insertWorkItem({ id: verifyId, type: "verification", resourceKey, headSha });
    const lease = await acquirePrActorLease(pool, {
      resourceKey,
      workType: "verification",
      workItemId: verifyId,
      holderId: "verify-denied-holder",
      ttlSeconds: 120,
    });
    if (!lease.acquired) throw new Error("expected lease");
    const item = makeVerificationWorkItem({
      id: verifyId,
      owner: "o",
      repo: "r",
      prNumber: 207,
      resourceKey,
      headSha,
      source: "slash",
    });
    const { surface, controls } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 207 },
      { headSha },
    );
    controls.setPushedCommits([{ sha: headSha, subject: "fix finding" }]);
    controls.setPullRequestReviews([
      {
        id: 89,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: "PR Agent Review",
        commitId: headSha,
        state: "CHANGES_REQUESTED",
        htmlUrl: "https://github.com/o/r/pull/207#pullrequestreview-89",
      },
    ]);
    controls.setReviewComments([
      {
        id: 501,
        inReplyToId: null,
        pullRequestReviewId: 89,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: `<!-- pr-agent:finding v=1 id=f_01ARZ3NDEKTSV4RRFFQ69G5FD9 lens=correctness sev=P1 -->\n**[P1]** Fix null check`,
        path: "src/app.ts",
        line: 10,
        originalLine: 10,
        htmlUrl: "https://github.com/o/r/pull/207#discussion_r501",
      },
    ]);
    controls.setReviewCommentBody(
      501,
      `<!-- pr-agent:finding v=1 id=f_01ARZ3NDEKTSV4RRFFQ69G5FD9 lens=correctness sev=P1 -->\n**[P1]** Fix null check`,
    );
    controls.setThreads(new Map([[501, { threadNodeId: "PRRT_501", isResolved: false }]]));
    await pool.query(
      `INSERT INTO publish_records (id, work_item_id, resource_key, review_lens, step, github_id, status, detail)
       VALUES ($1, $2, $3, 'review', 'inline_review', '89', 'completed', '{"reviewIds":[89]}'::jsonb)`,
      [randomUUID(), reviewId, resourceKey],
    );
    surface.resolveInlineReviewThread = async () => {
      throw new AppError({
        domain: "github",
        kind: "review_thread_resolution_denied",
        message: "Resource not accessible by integration",
      });
    };
    const baseFinishCheck = surface.finishReviewCheck.bind(surface);
    let checkCalls = 0;
    surface.finishReviewCheck = async (input) => {
      checkCalls += 1;
      if (checkCalls === 1) {
        throw new Error("transient check run failure during in-process verdict projection");
      }
      return baseFinishCheck(input);
    };

    vi.spyOn(verificationRunModule, "runVerification").mockResolvedValueOnce({
      lastAssistant: {} as never,
      submitted: true,
      payload: {
        verdicts: [
          {
            threadRootCommentId: 501,
            verdict: "fixed",
            evidence: "Guard added in commit",
            commitSha: headSha,
          },
        ],
      },
    });

    const execution = createVerificationWorkExecution({
      cfg,
      pool,
      boss: fakeBoss,
      installationSurface,
    });

    try {
      const result = await execution.execute(
        item,
        makeEnv({
          item,
          prSurface: surface,
          headSha,
          leaseEpoch: lease.leaseEpoch,
          attemptCount: 1,
        }),
      );
      expect(result).toMatchObject({ kind: "completed" });
      await pool.query("UPDATE agent_work_items SET status = 'completed' WHERE id = $1", [
        verifyId,
      ]);

      const pending = await getVerdictProjection(pool, {
        workItemId: verifyId,
        projectionKind: "verification_verdict",
        fence: fenceForEpoch(lease.leaseEpoch),
      });
      expect(pending?.verdictStatus).toBe("pending");
      expect(pending?.payload).toMatchObject({
        kind: "verification_verdict",
        degradation: expect.arrayContaining(["thread_resolution_denied"]),
        resolutionDeniedRootCommentIds: [501],
      });
      expect(pending?.payload).not.toHaveProperty("provisional");

      await pool.query(
        "UPDATE verdict_projections SET updated_at = NOW() - INTERVAL '120 seconds' WHERE work_item_id = $1",
        [verifyId],
      );
      const recovered = await recoverStrandedVerdictProjections({
        cfg,
        pool,
        minAgeSeconds: 30,
        createPrSurface: async (core) => (core.id === verifyId ? surface : null),
      });
      expect(recovered.projected).toBeGreaterThanOrEqual(1);

      const projected = await getVerdictProjection(pool, {
        workItemId: verifyId,
        projectionKind: "verification_verdict",
        fence: fenceForEpoch(lease.leaseEpoch),
      });
      expect(projected?.verdictStatus).toBe("projected");
      const successCheck = controls.events.find(
        (e) => e.kind === "finishReviewCheck" && e.conclusion === "success",
      );
      expect(successCheck).toBeDefined();
      const approveReview = controls.events.find(
        (e) => e.kind === "publishThreadBatch" && e.review.event === "APPROVE",
      );
      expect(approveReview).toBeDefined();
    } finally {
      await cleanupWorkItem(verifyId, resourceKey);
      await cleanupWorkItem(reviewId, resourceKey);
    }
  });

  it("verification executor: replays legacy workOutputInputFingerprint artifact without calling model", async () => {
    const headSha = "d".repeat(40);
    const id = randomUUID();
    const resourceKey = `phased/verify-legacy-fp-${id.slice(0, 8)}#208`;
    await insertWorkItem({ id, type: "verification", resourceKey, headSha });
    const lease = await acquirePrActorLease(pool, {
      resourceKey,
      workType: "verification",
      workItemId: id,
      holderId: "verify-legacy-fp-holder",
      ttlSeconds: 120,
    });
    if (!lease.acquired) throw new Error("expected lease");
    const item = makeVerificationWorkItem({
      id,
      owner: "o",
      repo: "r",
      prNumber: 208,
      resourceKey,
      headSha,
      source: "slash",
    });
    const { surface, controls } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 208 },
      { headSha },
    );
    controls.setPushedCommits([{ sha: headSha, subject: "fix finding" }]);
    controls.setPullRequestReviews([
      {
        id: 89,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: "PR Agent Review",
        commitId: headSha,
        state: "CHANGES_REQUESTED",
        htmlUrl: "https://github.com/o/r/pull/208#pullrequestreview-89",
      },
    ]);
    controls.setReviewComments([
      {
        id: 501,
        inReplyToId: null,
        pullRequestReviewId: 89,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: `<!-- pr-agent:finding v=1 id=f_01ARZ3NDEKTSV4RRFFQ69G5FD8 lens=correctness sev=P1 -->\n**[P1]** Fix null check`,
        path: "src/app.ts",
        line: 10,
        originalLine: 10,
        htmlUrl: "https://github.com/o/r/pull/208#discussion_r501",
      },
    ]);
    controls.setThreads(
      new Map([
        [
          501,
          {
            threadNodeId: "PRRT_501",
            rootCommentId: 501,
            isResolved: false,
            isOutdated: false,
            diffSide: "RIGHT",
            path: "src/app.ts",
            line: 10,
            startLine: null,
            originalLine: 10,
            originalStartLine: null,
            commentsComplete: true,
            comments: [
              {
                databaseId: 501,
                authorLogin: "pr-agent[bot]",
                body: `<!-- pr-agent:finding v=1 id=f_01ARZ3NDEKTSV4RRFFQ69G5FD8 lens=correctness sev=P1 -->\n**[P1]** Fix null check`,
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
                url: "https://github.com/o/r/pull/208#discussion_r501",
              },
            ],
          },
        ],
      ]),
    );

    await pool.query(
      `INSERT INTO publish_records (id, work_item_id, resource_key, review_lens, step, github_id, status, detail)
       VALUES ($1, $2, $3, 'review', 'inline_review', '89', 'completed', '{"reviewIds":[89]}'::jsonb)`,
      [randomUUID(), id, resourceKey],
    );
    const legacyFingerprint = workOutputInputFingerprint({
      workItemId: id,
      headSha,
      inventoryIds: [501],
      objectionKeys: [],
      changedFilePaths: [],
    });
    await saveWorkOutputArtifact(pool, {
      workItemId: id,
      artifactKind: "verification_payload",
      headSha,
      inputFingerprint: legacyFingerprint,
      payload: {
        payload: {
          verdicts: [
            {
              threadRootCommentId: 501,
              verdict: "fixed",
              evidence: "Legacy artifact fixed",
              commitSha: headSha,
            },
          ],
        },
        policyResult: { kind: "absent" },
      },
      fence: fenceForEpoch(lease.leaseEpoch),
      attemptCount: cfg.queue.retryLimit + 1,
    });

    const runSpy = vi.spyOn(verificationRunModule, "runVerification");
    const execution = createVerificationWorkExecution({
      cfg,
      pool,
      boss: fakeBoss,
      installationSurface,
    });
    let beginAttempts = 0;
    const baseEnv = makeEnv({
      item,
      prSurface: surface,
      headSha,
      leaseEpoch: lease.leaseEpoch,
      attemptCount: 1,
    });
    const env = {
      ...baseEnv,
      beginAttempt: async () => {
        beginAttempts += 1;
        return baseEnv.beginAttempt();
      },
    };

    try {
      const result = await execution.execute(item, env);
      expect(result).toMatchObject({ kind: "completed" });
      expect(runSpy).not.toHaveBeenCalled();
      expect(beginAttempts).toBe(0);
      expect(await artifactCount(id)).toBe(0);
    } finally {
      await cleanupWorkItem(id, resourceKey);
    }
  });

  it("triage executor: persists triage_payload with push blocked in Produce and replays apply on fresh checkout without LLM or beginAttempt", async () => {
    const headSha = "f".repeat(40);
    const committedSha = "c".repeat(40);
    const replayedSha = "d".repeat(40);
    const diff =
      "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-bad\n+ok\n";
    const id = randomUUID();
    const resourceKey = `phased/triage-replay-${id.slice(0, 8)}#207`;
    await insertWorkItem({ id, type: "triage", resourceKey, headSha });
    const lease = await acquirePrActorLease(pool, {
      resourceKey,
      workType: "triage",
      workItemId: id,
      holderId: "phased-triage-holder",
      ttlSeconds: 60,
    });
    expect(lease.acquired).toBe(true);
    if (!lease.acquired) return;

    const item = makeTriageWorkItem({
      id,
      owner: "o",
      repo: "r",
      prNumber: 207,
      resourceKey,
      headSha,
    });
    const { surface, controls } = createFakePrSurface(
      { owner: "o", repo: "r", prNumber: 207 },
      { headSha },
    );
    controls.setPullRequestReviews([
      {
        id: 91,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: "PR Agent Review",
        commitId: headSha,
        state: "CHANGES_REQUESTED",
        htmlUrl: "https://github.com/o/r/pull/207#pullrequestreview-91",
      },
    ]);
    controls.setReviewComments([
      {
        id: 601,
        inReplyToId: null,
        pullRequestReviewId: 91,
        userId: 1,
        authorLogin: "pr-agent[bot]",
        body: `<!-- pr-agent:finding v=1 id=f_01ARZ3NDEKTSV4RRFFQ69G5FC2 lens=correctness sev=P1 -->\n**[P1]** Guard null`,
        path: "src/app.ts",
        line: 1,
        originalLine: 1,
        htmlUrl: "https://github.com/o/r/pull/207#discussion_r601",
      },
    ]);
    controls.setThreads(
      new Map([
        [
          601,
          {
            threadNodeId: "PRRT_601",
            rootCommentId: 601,
            isResolved: false,
            isOutdated: false,
            diffSide: "RIGHT",
            path: "src/app.ts",
            line: 1,
            startLine: null,
            originalLine: 1,
            originalStartLine: null,
            commentsComplete: true,
            comments: [
              {
                databaseId: 601,
                authorLogin: "pr-agent[bot]",
                body: `<!-- pr-agent:finding v=1 id=f_01ARZ3NDEKTSV4RRFFQ69G5FC2 lens=correctness sev=P1 -->\n**[P1]** Guard null`,
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
                url: "https://github.com/o/r/pull/207#discussion_r601",
              },
            ],
          },
        ],
      ]),
    );
    await pool.query(
      `INSERT INTO publish_records (id, work_item_id, resource_key, review_lens, step, github_id, status, detail)
       VALUES ($1, $2, $3, 'review', 'inline_review', '91', 'completed', '{"reviewIds":[91]}'::jsonb)`,
      [randomUUID(), id, resourceKey],
    );

    let produceBeforePushBlocked = false;
    let projectPushes = 0;
    let checkoutCalls = 0;
    vi.spyOn(writablePrCheckoutModule, "withWritablePrCheckout").mockImplementation(
      async (params, run) => {
        checkoutCalls += 1;
        if (checkoutCalls === 1) {
          try {
            await params.beforePush?.();
          } catch (error) {
            if (error instanceof AppError && error.code === "triage.produce_push_blocked") {
              produceBeforePushBlocked = true;
            }
          }
          return run({
            dir: "/tmp/triage-produce",
            reader: {} as never,
            headRef: "feature",
            baseSha: headSha,
            commit: vi.fn(),
            push: async () => {
              await params.beforePush?.();
            },
            listCommittedShas: () => [committedSha],
            listCommittedDetails: () => [{ sha: committedSha, subject: "fix: guard null", diff }],
          });
        }
        return run({
          dir: "/tmp/triage-project",
          reader: {} as never,
          headRef: "feature",
          baseSha: headSha,
          commit: vi.fn(async () => ({ sha: replayedSha, diff })),
          push: async () => {
            await params.beforePush?.();
            projectPushes += 1;
            if (projectPushes === 1) {
              throw Object.assign(new Error("transient 400 before push accept"), { status: 400 });
            }
            controls.setPushedCommits([{ sha: replayedSha, subject: "fix: guard null" }]);
          },
          listCommittedShas: () => [replayedSha],
          listCommittedDetails: () => [{ sha: replayedSha, subject: "fix: guard null", diff }],
        });
      },
    );
    vi.spyOn(triageRenderModule, "replayPreviewHunks").mockImplementation(async ({ checkout }) => {
      await checkout.commit({ files: ["src/app.ts"], subject: "fix: guard null" });
      return {
        commitByThreadRootCommentId: new Map([[601, replayedSha]]),
        commitErrors: [],
      };
    });
    let llmRuns = 0;
    vi.spyOn(triageRunModule, "runFullPrTriage").mockImplementation(async () => {
      llmRuns += 1;
      return {
        lastAssistant: {} as never,
        submitted: true,
        payload: {
          verdicts: [
            {
              verdict: "fixed",
              threadRootCommentId: 601,
              commitSha: committedSha,
              evidence: "guarded null",
            },
          ],
        },
        commitByThreadRootCommentId: new Map([[601, committedSha]]),
        commitErrors: [],
      };
    });

    const execution = createTriageWorkExecution({
      cfg,
      pool,
      boss: fakeBoss,
      installationSurface,
    });
    let beginAttempts = 0;
    const countedEnv = (attemptCount: number) => {
      const base = makeEnv({
        item,
        prSurface: surface,
        headSha,
        leaseEpoch: lease.leaseEpoch,
        attemptCount,
      });
      return {
        ...base,
        beginAttempt: async () => {
          beginAttempts += 1;
          return base.beginAttempt();
        },
      };
    };

    try {
      await expect(execution.execute(item, countedEnv(1))).rejects.toMatchObject({
        code: "operation_intent.mutation_failed",
      });
      expect(produceBeforePushBlocked).toBe(true);
      expect(llmRuns).toBe(1);
      expect(beginAttempts).toBe(1);
      expect(projectPushes).toBe(1);
      expect(await artifactCount(id)).toBe(1);
      const saved = await getWorkOutputArtifact(pool, {
        workItemId: id,
        artifactKind: "triage_payload",
        fence: fenceForEpoch(lease.leaseEpoch),
      });
      expect(saved?.artifactKind).toBe("triage_payload");

      const replayed = await execution.execute(item, countedEnv(2));
      expect(replayed).toMatchObject({ kind: "completed" });
      expect(llmRuns).toBe(1);
      expect(beginAttempts).toBe(1);
      expect(projectPushes).toBe(2);
      expect(await artifactCount(id)).toBe(0);
    } finally {
      await cleanupWorkItem(id, resourceKey);
    }
  });
});
