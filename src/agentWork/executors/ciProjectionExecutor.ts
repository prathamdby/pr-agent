import { productionInstallationSurface } from "../installationSurface.ts";
import { unfencedSurface } from "../writeFence.ts";
import { createPublishContext } from "../publishOnce.ts";
import {
  type Config,
  CI_PROJECTION_DEBOUNCE_SECONDS,
  CI_PROJECTION_MAX_RETRIES,
  CI_PROJECTION_RETRY_MAX_DELAY_SECONDS,
  REVIEW_SUMMARY_SENTINEL,
  SUBMIT_ONLY_MAX_TOOL_ROUNDS,
  VERIFICATION_PUBLISH_LENS,
  isAnyReviewLens,
  LEGACY_REVIEW_SUMMARY_SENTINELS,
} from "../../settings/index.ts";
import type { Pool } from "pg";
import type { PgBoss } from "pg-boss";
import { logDebug, logWarn } from "../../evlog.ts";
import { type PrConversationComment, type PrSurface } from "../../github/prSurface.ts";
import {
  getSharedRateLimitCircuit,
  isSharedRateLimitCircuitOpen,
} from "../../github/rateLimitCircuit.ts";
import {
  injectVerificationFailureIntoCiCell,
  parseVerificationFailureReason,
  renderVerificationFailureBlock,
  applyCiProjectionBodyUpdate,
  decideCiProjectionBodyUpdate,
  renderCiSummaryCell,
  shouldRenderCiSummaryRow,
  formatReviewActionLineCiStatus,
  type VerificationFailureReason,
} from "../../review/ci.ts";
import {
  CI_SUMMARY_SYSTEM_PROMPT,
  buildCiContextUserMessage,
} from "../../prompts/featurePrompts.ts";
import { createFeaturePiSession } from "../../agent/runtime/featureSession.ts";
import {
  ciAuthorInputFromFacts,
  ciSummaryFromFacts,
  factsOnlyFailingSummary,
  fetchCiAuthorContext,
  hashCiFacts,
  headCiFactsAreComplete,
  mergeCiSummaryWithFacts,
  parseCiAuthoredCache,
  parseCiSummaryLlmText,
  type CiAuthoredCache,
  type CiSummaryAuthor,
} from "../../review/ci.ts";
import {
  parseReviewMetaFromCommentBody,
  parseProgressRevisionState,
} from "../../review/run/reviewRender.ts";
import { captureCiStateChanged } from "../../analytics/workCompleted.ts";
import { storePrHeadCiAuthored } from "../prHeadCiState.ts";
import { reviewVerdict, asTerminalOwnCheckStatus } from "../reviewVerdict.ts";
import { requestHeadCiProjection } from "../prHeadCiState.ts";
import {
  asPrNumbers,
  ciProjectionRetryDedupeSuffix,
  clearProjectionRepairPending,
  hasLiveCiProjectionRetry,
  headCiListingPhase,
  listPrNumbersForHeadFromWorkItems,
  listTerminalReviewsForHead,
  loadPrHeadCiState,
  newestHeadShaForResource,
  refreshPrHeadCiFromGithubSnapshot,
  removePrNumbersForHead,
  seedPrHeadCiStateFromSnapshot,
  storePrNumbersForHead,
  type PrHeadCiStateRow,
} from "../prHeadCiState.ts";
import { httpStatus, isGithubRateLimitError } from "../../github/githubErrors.ts";

import { getProgressCommentOwner } from "../publishRecordRepository.ts";
import { getWorkItemCore } from "../workItemStateRepository.ts";
import { prResourceKey, type CiProjectionJobData } from "../types.ts";
import { errorLogFields, errorMessage } from "../../errors/appError.ts";
import { classifyFailure, classifiedFailureLogFields } from "../../errors/classifiedFailure.ts";
import {
  loadGithubCapabilityObservation,
  loadGithubCiSourceAvailability,
  recordGithubCiSourceReads,
  recordGithubCapabilityDenial,
  saveGithubCapabilityObservation,
  nextGithubCapabilityObservationGeneration,
  type GithubCiSourceAvailability,
  type GithubCiSourceRead,
} from "../installationSurface.ts";
import {
  capabilityObservationUnconfirmed,
  createReviewCapabilityPolicy,
  unknownInstallationCapabilities,
} from "../../github/installationCapabilities.ts";
import type { CiStatusSourcesResult } from "../../github/ciStatus.ts";
import { ciSourcesComplete } from "../../review/ci.ts";

function createAgentCiSummaryAuthor(cfg: Config): CiSummaryAuthor {
  return async (input) => {
    if (input.status !== "failing") {
      return {
        headline:
          input.status === "passing"
            ? "✅ All CI is passing"
            : input.status === "pending"
              ? "⏳ CI still running"
              : "No CI checks on this head",
        failures: [],
      };
    }

    const session = await createFeaturePiSession({
      role: "ci_summary",
      cfg,
      systemPrompt: CI_SUMMARY_SYSTEM_PROMPT,
      tools: [],
      executors: {},
    });
    try {
      const prompt = buildCiContextUserMessage({
        status: input.status,
        checkNames: input.checks.map((check) => check.name),
        failingNames: input.checks.filter((check) => check.failing).map((check) => check.name),
        condensedLogs: input.condensedLogs,
      });
      const turn = await session.send(prompt, {
        maxToolRounds: SUBMIT_ONLY_MAX_TOOL_ROUNDS,
        phase: "ci_summary",
        checkpointId: "ci_summary:ci_summary",
      });
      const fields = parseCiSummaryLlmText(turn.text);
      logDebug("review_ci_summary_authored", {
        failureCount: fields.failures.length,
        headlineChars: fields.headline.length,
      });
      return fields;
    } catch (error) {
      logWarn("review_ci_summary_author_failed", {
        ...errorLogFields(error),
        ...classifiedFailureLogFields(classifyFailure(error, { phase: "ci_summary" })),
      });
      return null;
    } finally {
      await session.dispose();
    }
  };
}

async function authorHeadCiIfFactsChanged(params: {
  readonly cfg: Config;
  readonly pool: Pool;
  readonly prSurface: PrSurface;
  readonly row: PrHeadCiStateRow;
  readonly author?: CiSummaryAuthor;
}): Promise<PrHeadCiStateRow> {
  if (params.row.rollup !== "failing") return params.row;
  const factsHash = hashCiFacts(params.row.checks);
  if (parseCiAuthoredCache(params.row.authored)?.factsHash === factsHash) return params.row;
  const context = await fetchCiAuthorContext({
    prSurface: params.prSurface,
    headSha: params.row.headSha,
    checks: params.row.checks,
  });
  const input = ciAuthorInputFromFacts(params.row.checks, context.condensedLogs);
  const llm = await (params.author ?? createAgentCiSummaryAuthor(params.cfg))(input);
  const summary = llm ? mergeCiSummaryWithFacts(input, llm) : factsOnlyFailingSummary(input);
  const permissionNote = summary.permissionNote ?? context.permissionNote;
  const authored: CiAuthoredCache = {
    factsHash,
    headline: summary.headline,
    failures: summary.failures,
    authoredAt: new Date().toISOString(),
    ...(permissionNote ? { permissionNote } : {}),
  };
  await storePrHeadCiAuthored(
    params.pool,
    params.row.owner,
    params.row.repo,
    params.row.headSha,
    authored,
  );
  return { ...params.row, authored };
}

const SUMMARY_SENTINELS = [REVIEW_SUMMARY_SENTINEL, ...LEGACY_REVIEW_SUMMARY_SENTINELS] as const;

export type CiProjectionSurfaceFactory = (prNumber: number) => Promise<PrSurface>;

export type CiProjectionPrResult = "current" | "updated" | "retry" | "irrelevant" | "not_found";

async function resolvePrNumbers(params: {
  readonly pool: Pool;
  readonly owner: string;
  readonly repo: string;
  readonly headSha: string;
  readonly stored: unknown;
  readonly listPulls: () => Promise<readonly { readonly number: number }[]>;
}): Promise<{ readonly all: number[]; readonly discovered: number[] }> {
  const stored = asPrNumbers(params.stored);
  const fromWork = await listPrNumbersForHeadFromWorkItems(
    params.pool,
    params.owner,
    params.repo,
    params.headSha,
  );
  let pulls: readonly { readonly number: number }[];
  try {
    pulls = await params.listPulls();
  } catch (error) {
    if (httpStatus(error) === 404) {
      logWarn("ci_projection_list_pulls_not_found", {
        owner: params.owner,
        repo: params.repo,
        headSha: params.headSha,
        message: errorMessage(error),
      });
      pulls = [];
    } else {
      throw error;
    }
  }
  const discovered = [
    ...new Set([...fromWork, ...pulls.map((pull) => pull.number).filter((n) => n > 0)]),
  ];
  return {
    all: [...new Set([...stored, ...discovered])],
    discovered,
  };
}

async function reconcileOwnVerdicts(params: {
  readonly cfg: Config;
  readonly pool: Pool;
  readonly prSurface: PrSurface;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
}) {
  const items = await listTerminalReviewsForHead(
    params.pool,
    params.owner,
    params.repo,
    params.prNumber,
    params.headSha,
  );
  for (const item of items) {
    if (!isAnyReviewLens(item.reviewLens)) continue;
    try {
      await reviewVerdict({
        pool: params.pool,
        prSurface: params.prSurface,
        owner: params.owner,
        repo: params.repo,
        prNumber: params.prNumber,
        workItemId: item.id,
        resourceKey: item.resourceKey,
        reviewLens: item.reviewLens,
        headSha: params.headSha,
        leaseEpoch: null,
        commitStatusEnabled: params.cfg.features.commitStatus,
        summaryCommentId: null,
      }).repairIfOpen();
    } catch (error) {
      logWarn("ci_projection_own_verdict_failed", {
        workItemId: item.id,
        resourceKey: item.resourceKey,
        message: errorMessage(error),
      });
    }
  }
}

async function verificationFailureState(
  pool: Pool,
  resourceKey: string,
  headSha: string,
): Promise<VerificationFailureReason | null> {
  const detail = await createPublishContext(pool, {
    resourceKey: resourceKey,
    reviewLens: VERIFICATION_PUBLISH_LENS,
  }).latest("verification_failure");
  if (detail == null) return null;
  if (detail.active === false) return null;
  if (detail.headSha !== headSha) return null;
  return parseVerificationFailureReason(detail.reason);
}

function renderProjectedCell(
  row: PrHeadCiStateRow,
  failureReason: VerificationFailureReason | null,
): string | null {
  const rendered = ciSummaryFromFacts(row.checks, row.version, row.authored, {
    checkRunsComplete: headCiFactsAreComplete(row.rollup),
    sourceAvailability: row.sourceAvailability,
  });
  if (!shouldRenderCiSummaryRow(rendered.summary)) return null;
  let cell = renderCiSummaryCell(rendered.summary, row.headSha, rendered.version);
  if (failureReason !== null) {
    cell = injectVerificationFailureIntoCiCell(cell, renderVerificationFailureBlock(failureReason));
  }
  return cell;
}

function projectedActionPhrase(row: PrHeadCiStateRow): string {
  const rendered = ciSummaryFromFacts(row.checks, row.version, row.authored, {
    checkRunsComplete: headCiFactsAreComplete(row.rollup),
    sourceAvailability: row.sourceAvailability,
  });
  return formatReviewActionLineCiStatus(rendered.summary);
}

type VerifiedBotAuthor = {
  readonly botLogin: string;
  readonly botUserId: number | null;
};

function commentNumericAuthorId(comment: PrConversationComment): number | null {
  const authorId: unknown = Reflect.get(comment, "authorId");
  if (typeof authorId === "number" && Number.isSafeInteger(authorId) && authorId > 0) {
    return authorId;
  }
  const userId: unknown = Reflect.get(comment, "userId");
  if (typeof userId === "number" && Number.isSafeInteger(userId) && userId > 0) {
    return userId;
  }
  return null;
}

function isVerifiedBotSummaryComment(
  comment: PrConversationComment,
  author: VerifiedBotAuthor,
): boolean {
  if (author.botLogin.length === 0 || comment.authorLogin !== author.botLogin) return false;
  const commentAuthorId = commentNumericAuthorId(comment);
  if (commentAuthorId != null && author.botUserId != null) {
    return commentAuthorId === author.botUserId;
  }
  if (commentAuthorId != null && author.botUserId == null) {
    return false;
  }
  return true;
}

function findHeadSummaryComments(
  comments: readonly PrConversationComment[],
  headSha: string,
  author: VerifiedBotAuthor,
): PrConversationComment[] {
  return comments.filter((comment) => {
    if (!isVerifiedBotSummaryComment(comment, author)) return false;
    if (!SUMMARY_SENTINELS.some((sentinel) => comment.body.startsWith(sentinel))) return false;
    const meta = parseReviewMetaFromCommentBody(comment.body);
    return meta?.headSha === headSha;
  });
}

async function findSupersededSummaryComment(params: {
  readonly pool: Pool;
  readonly prSurface: PrSurface;
  readonly comments: readonly PrConversationComment[];
  readonly author: VerifiedBotAuthor;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
}): Promise<PrConversationComment | "retry" | "not_found" | null> {
  const latest = params.comments
    .filter(
      (comment) =>
        isVerifiedBotSummaryComment(comment, params.author) &&
        SUMMARY_SENTINELS.some((sentinel) => comment.body.startsWith(sentinel)),
    )
    .at(-1);
  if (latest == null) return null;
  const meta = parseReviewMetaFromCommentBody(latest.body);
  if (meta == null || meta.headSha === params.headSha) return null;

  const workItemId = parseProgressRevisionState(latest.body)?.workItemId;
  if (workItemId == null) return null;
  const owner = await getWorkItemCore(params.pool, workItemId);
  if (owner == null || asTerminalOwnCheckStatus(owner.status) == null) return null;

  let prHead: string;
  try {
    prHead = await params.prSurface.getHeadSha();
  } catch (error) {
    if (httpStatus(error) === 404) {
      logWarn("ci_projection_pr_not_found", {
        owner: params.owner,
        repo: params.repo,
        pr: params.prNumber,
        headSha: params.headSha,
        stage: "get_head_sha",
        message: errorMessage(error),
      });
      return "not_found";
    }
    logWarn("ci_projection_pr_head_failed", {
      headSha: params.headSha,
      commentId: latest.id,
      message: errorMessage(error),
    });
    return "retry";
  }
  return prHead === params.headSha ? latest : null;
}

function aggregatePrResults(results: readonly CiProjectionPrResult[]): CiProjectionPrResult {
  if (results.some((result) => result === "retry")) return "retry";
  if (results.some((result) => result === "updated")) return "updated";
  if (results.some((result) => result === "current")) return "current";
  return "irrelevant";
}

async function projectOnePr(params: {
  readonly cfg: Config;
  readonly pool: Pool;
  readonly boss: PgBoss;
  readonly data: CiProjectionJobData;
  readonly row: PrHeadCiStateRow;
  readonly prNumber: number;
  readonly prSurface: PrSurface;
  readonly botIdentity?: { readonly userId: number; readonly login: string };
}): Promise<CiProjectionPrResult> {
  const resourceKey = prResourceKey(params.data.owner, params.data.repo, params.prNumber);
  const newest = await newestHeadShaForResource(params.pool, resourceKey);
  const staleHead = newest != null && newest !== params.data.headSha;
  if (staleHead) {
    logDebug("ci_projection_skipped_stale_head", {
      owner: params.data.owner,
      repo: params.data.repo,
      pr: params.prNumber,
      headSha: params.data.headSha,
      newest,
    });
  }

  const [, verificationFailureReason, commentsResult] = await Promise.all([
    staleHead
      ? Promise.resolve()
      : reconcileOwnVerdicts({
          cfg: params.cfg,
          pool: params.pool,
          prSurface: params.prSurface,
          owner: params.data.owner,
          repo: params.data.repo,
          prNumber: params.prNumber,
          headSha: params.data.headSha,
        }),
    verificationFailureState(params.pool, resourceKey, params.data.headSha),
    params.prSurface.listConversationComments().then(
      (result) => ({ ok: true as const, comments: result.comments }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  ]);
  const nextCell = renderProjectedCell(params.row, verificationFailureReason);
  const actionPhrase = projectedActionPhrase(params.row);

  if (!commentsResult.ok) {
    if (httpStatus(commentsResult.error) === 404) {
      logWarn("ci_projection_pr_not_found", {
        owner: params.data.owner,
        repo: params.data.repo,
        pr: params.prNumber,
        headSha: params.data.headSha,
        stage: "list_comments",
        message: errorMessage(commentsResult.error),
      });
      return "not_found";
    }
    logWarn("ci_projection_list_comments_failed", {
      owner: params.data.owner,
      repo: params.data.repo,
      pr: params.prNumber,
      message: errorMessage(commentsResult.error),
    });
    return "retry";
  }
  const comments = commentsResult.comments;

  const noGateResult = staleHead ? "irrelevant" : "current";
  if (nextCell == null) return noGateResult;

  const botLogin = params.botIdentity?.login ?? (await params.prSurface.getBotLogin());
  const verifiedAuthor: VerifiedBotAuthor = {
    botLogin: botLogin.trim(),
    botUserId: params.botIdentity?.userId ?? null,
  };

  let targets = staleHead
    ? []
    : findHeadSummaryComments(comments, params.data.headSha, verifiedAuthor);
  let supersededHead = false;
  if (targets.length === 0) {
    const superseded = await findSupersededSummaryComment({
      pool: params.pool,
      prSurface: params.prSurface,
      comments,
      author: verifiedAuthor,
      owner: params.data.owner,
      repo: params.data.repo,
      prNumber: params.prNumber,
      headSha: params.data.headSha,
    });
    if (superseded === "retry" || superseded === "not_found") return superseded;
    if (superseded == null) return noGateResult;
    targets = [superseded];
    supersededHead = true;
  }

  let sawUpdate = false;
  let sawCurrent = false;
  for (const comment of targets) {
    const decision = decideCiProjectionBodyUpdate(
      comment.body,
      params.data.headSha,
      params.row.version,
      { supersededHead },
    );
    if (decision.kind === "reject") continue;
    if (decision.kind === "current") {
      sawCurrent = true;
      continue;
    }

    const firstRevision = parseProgressRevisionState(comment.body);
    const firstApply = applyCiProjectionBodyUpdate(
      comment.body,
      nextCell,
      params.data.headSha,
      params.row.version,
      { actionPhrase, supersededHead },
    );
    if (firstApply == null || firstApply.kind === "current") {
      sawCurrent = true;
      continue;
    }

    let latestBody: string | undefined;
    try {
      const sentinel = SUMMARY_SENTINELS.find((candidate) => comment.body.startsWith(candidate));
      if (sentinel != null) {
        const resolved = await params.prSurface.resolveProgressComment(sentinel, comment.id);
        if (resolved != null && resolved.id === comment.id) {
          if (resolved.body != null) {
            latestBody = resolved.body;
          } else {
            const reread = (await params.prSurface.listConversationComments()).comments;
            latestBody = reread.find(
              (entry) =>
                entry.id === comment.id && isVerifiedBotSummaryComment(entry, verifiedAuthor),
            )?.body;
          }
        }
      } else {
        const reread = (await params.prSurface.listConversationComments()).comments;
        latestBody = reread.find(
          (entry) => entry.id === comment.id && isVerifiedBotSummaryComment(entry, verifiedAuthor),
        )?.body;
      }
    } catch (error) {
      if (httpStatus(error) === 404) {
        logWarn("ci_projection_pr_not_found", {
          owner: params.data.owner,
          repo: params.data.repo,
          pr: params.prNumber,
          headSha: params.data.headSha,
          stage: "reread_comments",
          message: errorMessage(error),
        });
        return "not_found";
      }
      logWarn("ci_projection_reread_failed", {
        owner: params.data.owner,
        repo: params.data.repo,
        pr: params.prNumber,
        commentId: comment.id,
        message: errorMessage(error),
      });
      return "retry";
    }
    if (latestBody == null) continue;
    const secondRevision = parseProgressRevisionState(latestBody);
    if (
      firstRevision?.revision !== secondRevision?.revision ||
      firstRevision?.workItemId !== secondRevision?.workItemId
    ) {
      logDebug("ci_projection_progress_revision_moved", {
        owner: params.data.owner,
        repo: params.data.repo,
        pr: params.prNumber,
        commentId: comment.id,
      });
      return "retry";
    }

    const writeApply = applyCiProjectionBodyUpdate(
      latestBody,
      nextCell,
      params.data.headSha,
      params.row.version,
      { actionPhrase, supersededHead },
    );
    if (writeApply == null || writeApply.kind === "current") {
      sawCurrent = true;
      continue;
    }

    try {
      await params.prSurface.editComment(comment.id, writeApply.body);
    } catch (error) {
      if (isGithubRateLimitError(error)) {
        logWarn("ci_projection_edit_failed", {
          owner: params.data.owner,
          repo: params.data.repo,
          pr: params.prNumber,
          commentId: comment.id,
          message: errorMessage(error),
        });
        return "retry";
      }
      const status = httpStatus(error);
      if (status === 404) {
        logDebug("ci_projection_comment_not_found", {
          owner: params.data.owner,
          repo: params.data.repo,
          pr: params.prNumber,
          commentId: comment.id,
          kind: "review_summary",
        });
        continue;
      }
      if (status === 403) {
        logWarn("ci_projection_edit_forbidden", {
          owner: params.data.owner,
          repo: params.data.repo,
          pr: params.prNumber,
          commentId: comment.id,
          message: errorMessage(error),
        });
        continue;
      }
      logWarn("ci_projection_edit_failed", {
        owner: params.data.owner,
        repo: params.data.repo,
        pr: params.prNumber,
        commentId: comment.id,
        message: errorMessage(error),
      });
      return "retry";
    }

    sawUpdate = true;
    const owner = await getProgressCommentOwner(params.pool, resourceKey, "review");
    if (owner != null) {
      await createPublishContext(params.pool, {
        workItemId: owner.workItemId,
        resourceKey,
        reviewLens: "review",
        step: "ci_cell",
        githubId: comment.id,
        leaseEpoch: null,
        detail: {
          headSha: params.data.headSha,
          version: params.row.version,
          commentId: comment.id,
        },
      }).record();
    }
    logDebug("ci_projection_patched", {
      owner: params.data.owner,
      repo: params.data.repo,
      pr: params.prNumber,
      commentId: comment.id,
      version: params.row.version,
    });
  }

  if (sawUpdate) return "updated";
  if (sawCurrent) return "current";
  return "irrelevant";
}

function captureListingRollupChange(
  data: CiProjectionJobData,
  previousRollup: PrHeadCiStateRow["rollup"],
  row: PrHeadCiStateRow,
) {
  if (previousRollup === row.rollup) return;
  captureCiStateChanged({
    installationId: data.installationId,
    owner: data.owner,
    repo: data.repo,
    headSha: data.headSha,
    fromRollup: previousRollup,
    toRollup: row.rollup,
    version: row.version,
  });
}

function normalizedRetryAttempt(data: CiProjectionJobData): number {
  return typeof data.retryAttempt === "number" &&
    Number.isSafeInteger(data.retryAttempt) &&
    data.retryAttempt > 0
    ? data.retryAttempt
    : 0;
}

function stripRetryAttempt(
  data: CiProjectionJobData,
): Omit<CiProjectionJobData, "kind" | "retryAttempt"> {
  return {
    installationId: data.installationId,
    owner: data.owner,
    repo: data.repo,
    headSha: data.headSha,
    ...(data.webhookEventId != null ? { webhookEventId: data.webhookEventId } : {}),
    ...(data.delivery != null ? { delivery: data.delivery } : {}),
    ...(data.correlations != null ? { correlations: data.correlations } : {}),
  };
}

function retryDelaySeconds(nextAttempt: number): number {
  return Math.min(
    CI_PROJECTION_RETRY_MAX_DELAY_SECONDS,
    CI_PROJECTION_DEBOUNCE_SECONDS * 2 ** (nextAttempt - 1),
  );
}

async function finishNoPrHead(params: {
  readonly pool: Pool;
  readonly data: CiProjectionJobData;
  readonly row: PrHeadCiStateRow | null;
}): Promise<void> {
  logDebug("ci_projection_no_prs", {
    owner: params.data.owner,
    repo: params.data.repo,
    headSha: params.data.headSha,
    version: params.row?.version ?? null,
  });
  if (params.row?.projectionRepairPending) {
    logWarn("ci_projection_repair_unreachable", {
      owner: params.data.owner,
      repo: params.data.repo,
      headSha: params.data.headSha,
      reason: "no_prs",
    });
    await clearProjectionRepairPending(
      params.pool,
      params.data.owner,
      params.data.repo,
      params.data.headSha,
    );
  }
}

async function scheduleCiProjectionRetry(params: {
  readonly pool: Pool;
  readonly boss: PgBoss;
  readonly data: CiProjectionJobData;
  readonly version: number;
  readonly reason: "seed" | "pending_refresh" | "pr_projection";
}): Promise<void> {
  const nextAttempt = normalizedRetryAttempt(params.data) + 1;
  if (nextAttempt <= CI_PROJECTION_MAX_RETRIES) {
    if (
      await hasLiveCiProjectionRetry(params.pool, {
        owner: params.data.owner,
        repo: params.data.repo,
        headSha: params.data.headSha,
        version: params.version,
        minAttempt: nextAttempt,
      })
    ) {
      return;
    }
    await requestHeadCiProjection(
      params.boss,
      { ...stripRetryAttempt(params.data), retryAttempt: nextAttempt },
      {
        kind: "after",
        seconds: retryDelaySeconds(nextAttempt),
        dedupeSuffix: ciProjectionRetryDedupeSuffix(params.version, nextAttempt),
      },
    );
    return;
  }
  logWarn("ci_projection_retries_exhausted", {
    owner: params.data.owner,
    repo: params.data.repo,
    headSha: params.data.headSha,
    attempts: nextAttempt - 1,
    reason: params.reason,
  });
  if (
    await clearProjectionRepairPending(
      params.pool,
      params.data.owner,
      params.data.repo,
      params.data.headSha,
    )
  ) {
    logWarn("ci_projection_repair_unreachable", {
      owner: params.data.owner,
      repo: params.data.repo,
      headSha: params.data.headSha,
      reason: "retries_exhausted",
    });
  }
}

async function applyGithubCiListingIfNeeded(params: {
  readonly cfg: Config;
  readonly pool: Pool;
  readonly boss: PgBoss;
  readonly data: CiProjectionJobData;
  readonly row: PrHeadCiStateRow | null;
  readonly prNumbers: readonly number[];
  readonly probeSurface: PrSurface;
  readonly createSurface: CiProjectionSurfaceFactory;
  readonly availability?: GithubCiSourceAvailability;
}): Promise<{ readonly row: PrHeadCiStateRow | null; readonly retryNeeded: boolean }> {
  const phase = headCiListingPhase(params.row);
  if (phase === "none") return { row: params.row, retryNeeded: false };

  const surface =
    params.prNumbers.length > 0
      ? await params.createSurface(params.prNumbers[0] ?? 0)
      : params.probeSurface;
  let snapshot: Awaited<ReturnType<PrSurface["getCiStatus"]>> & Partial<CiStatusSourcesResult>;
  try {
    snapshot = await surface.getCiStatus(params.data.headSha);
  } catch (error) {
    const message = errorMessage(error);
    if (phase === "seed") {
      logWarn("ci_projection_seed_failed", {
        owner: params.data.owner,
        repo: params.data.repo,
        headSha: params.data.headSha,
        message,
      });
      return { row: null, retryNeeded: true };
    }
    logWarn("ci_projection_pending_refresh_failed", {
      owner: params.data.owner,
      repo: params.data.repo,
      headSha: params.data.headSha,
      message,
    });
    return { row: params.row, retryNeeded: true };
  }

  const listing = {
    owner: params.data.owner,
    repo: params.data.repo,
    headSha: params.data.headSha,
    checkRuns: snapshot.checkRuns,
    legacyStatuses: snapshot.legacyStatuses,
    githubAppId: params.cfg.github.appId,
    checkRunsComplete:
      snapshot.checkRunsComplete !== false && snapshot.legacyStatusesComplete !== false,
  };

  let listedRow: PrHeadCiStateRow;
  if (phase === "seed") {
    const seeded = await seedPrHeadCiStateFromSnapshot(params.pool, listing);
    captureListingRollupChange(params.data, seeded.previousRollup, seeded.row);
    listedRow = seeded.row;
  } else {
    const refreshed = await refreshPrHeadCiFromGithubSnapshot(params.pool, listing);
    captureListingRollupChange(params.data, refreshed.previousRollup, refreshed.row);
    listedRow = refreshed.row;
  }
  if (params.availability == null) return { row: listedRow, retryNeeded: false };
  const reads: GithubCiSourceRead[] = [];
  for (const source of ["checks", "statuses"] as const) {
    const detail = snapshot.sources?.[source];
    const access =
      detail?.access ?? (params.availability[source].access === "denied" ? "denied" : "available");
    const complete =
      detail?.complete ??
      (source === "checks"
        ? snapshot.checkRunsComplete !== false
        : snapshot.legacyStatusesComplete !== false);
    const listingRequired = !(access === "available" && complete);
    const state = params.availability[source];
    if (
      access === "unknown" ||
      (access === "available" && !complete) ||
      state.access !== access ||
      state.listingRequired !== listingRequired
    ) {
      reads.push({ source, access, complete });
    }
  }
  if (reads.length > 0) {
    await recordGithubCiSourceReads(params.pool, {
      ...params.data,
      generation: params.availability.generation,
      reads,
    });
  }
  const availability = await loadGithubCiSourceAvailability(params.pool, params.data);
  const latest = await loadPrHeadCiState(
    params.pool,
    params.data.owner,
    params.data.repo,
    params.data.headSha,
  );
  const scopedRow = withSourceAvailability(latest ?? listedRow, availability);
  if (
    Object.values(snapshot.sources ?? {}).some((source) => source.access === "unknown") &&
    headCiListingPhase(scopedRow) !== "none"
  ) {
    await requestHeadCiProjection(params.boss, stripRetryAttempt(params.data), {
      kind: "after",
      seconds: CI_PROJECTION_DEBOUNCE_SECONDS,
    });
  }
  return { row: scopedRow, retryNeeded: false };
}

function withSourceAvailability(
  row: PrHeadCiStateRow,
  sourceAvailability: GithubCiSourceAvailability,
): PrHeadCiStateRow {
  return {
    ...row,
    sourceAvailability,
    rollup:
      !ciSourcesComplete(sourceAvailability) && (row.rollup === "passing" || row.rollup === "none")
        ? "unknown"
        : row.rollup,
  };
}

export async function executeCiProjectionJob(
  cfg: Config,
  pool: Pool,
  boss: PgBoss,
  data: CiProjectionJobData,
  options?: {
    readonly createSurface?: CiProjectionSurfaceFactory;
    readonly author?: CiSummaryAuthor;
    readonly botIdentity?: { readonly userId: number; readonly login: string };
  },
) {
  if (await isSharedRateLimitCircuitOpen(pool, data.installationId)) {
    const circuit = await getSharedRateLimitCircuit(pool, data.installationId);
    const openUntil = circuit?.openUntil.getTime() ?? Date.now() + 60_000;
    const startAfter = Math.max(1, Math.ceil((openUntil - Date.now()) / 1000));
    await requestHeadCiProjection(boss, data, { kind: "after", seconds: startAfter });
    logDebug("ci_projection_deferred_rate_limit", {
      owner: data.owner,
      repo: data.repo,
      headSha: data.headSha,
      startAfter,
    });
    return;
  }

  const scope = { installationId: data.installationId, owner: data.owner, repo: data.repo };
  let observation = await loadGithubCapabilityObservation(pool, scope);
  let installation: Awaited<ReturnType<typeof productionInstallationSurface.token>> | undefined;
  if (
    (observation == null || capabilityObservationUnconfirmed(observation.capabilities)) &&
    options?.createSurface == null
  ) {
    const generation = await nextGithubCapabilityObservationGeneration(pool);
    const preflight = await productionInstallationSurface.preflight({ cfg, ...scope, generation });
    await saveGithubCapabilityObservation(pool, { ...scope, observation: preflight.observation });
    installation = preflight.installation;
    observation = await loadGithubCapabilityObservation(pool, scope);
  }
  let scopedAvailability =
    observation == null ? undefined : await loadGithubCiSourceAvailability(pool, data);
  let capabilityPolicy: ReturnType<typeof createReviewCapabilityPolicy> | undefined;
  if (observation != null) {
    const unknown = unknownInstallationCapabilities(
      { appId: cfg.github.appId, ...scope },
      String(observation.generation),
    );
    const availability = { ...unknown.availability, ...observation.capabilities };
    const scopedOperations = {
      ...availability,
      checksRead: scopedAvailability?.checks.access ?? availability.checksRead,
      statusesRead: scopedAvailability?.statuses.access ?? availability.statusesRead,
    };
    const generation = observation.generation;
    capabilityPolicy = createReviewCapabilityPolicy(
      {
        scope: { appId: cfg.github.appId, ...scope },
        generation: String(generation),
        availability: scopedOperations,
      },
      async (operation) => {
        await recordGithubCapabilityDenial(pool, { ...scope, generation, operation });
      },
    );
    if (
      capabilityPolicy.access("pullRequestsRead") === "denied" ||
      capabilityPolicy.access("commentsWrite") === "denied"
    ) {
      if (await clearProjectionRepairPending(pool, data.owner, data.repo, data.headSha)) {
        logWarn("ci_projection_repair_unreachable", {
          owner: data.owner,
          repo: data.repo,
          headSha: data.headSha,
          reason: "capability_denied",
        });
      }
      return;
    }
  }
  const createSurface: CiProjectionSurfaceFactory =
    options?.createSurface ??
    (async (prNumber) => {
      return productionInstallationSurface.create({
        cfg,
        installationId: data.installationId,
        owner: data.owner,
        repo: data.repo,
        prNumber,
        installation,
        capabilities: capabilityPolicy,
        mutationBoundary: unfencedSurface(),
      });
    });

  let row = await loadPrHeadCiState(pool, data.owner, data.repo, data.headSha);
  const storedPrNumbers = asPrNumbers(row?.prNumbers);
  const storedSet = new Set(storedPrNumbers);
  const probeSurface = await createSurface(storedPrNumbers[0] ?? 0);
  const { all: prNumbers, discovered } = await resolvePrNumbers({
    pool,
    owner: data.owner,
    repo: data.repo,
    headSha: data.headSha,
    stored: row?.prNumbers,
    listPulls: () => probeSurface.listPullsForHead(data.headSha),
  });
  if (discovered.length > 0 && (row == null || discovered.some((n) => !storedSet.has(n)))) {
    await storePrNumbersForHead(pool, data.owner, data.repo, data.headSha, discovered);
  }
  if (prNumbers.length === 0 && row?.seededAt == null) {
    await finishNoPrHead({ pool, data, row });
    return;
  }
  if (observation != null) {
    scopedAvailability = await loadGithubCiSourceAvailability(pool, data);
    row = await loadPrHeadCiState(pool, data.owner, data.repo, data.headSha);
    if (row != null) row = withSourceAvailability(row, scopedAvailability);
  }

  const listing = await applyGithubCiListingIfNeeded({
    cfg,
    pool,
    boss,
    data,
    row,
    prNumbers,
    probeSurface,
    createSurface,
    availability: scopedAvailability,
  });
  if (listing.row == null) {
    if (listing.retryNeeded) {
      const repairRow =
        row?.projectionRepairPending === true
          ? row
          : await loadPrHeadCiState(pool, data.owner, data.repo, data.headSha);
      if (repairRow?.projectionRepairPending === true) {
        await scheduleCiProjectionRetry({
          pool,
          boss,
          data,
          version: repairRow.version,
          reason: "seed",
        });
      }
    }
    return;
  }
  row = listing.row;

  try {
    if (capabilityPolicy?.access("actionsRead") === "denied") {
      logDebug("ci_projection_actions_unavailable", {
        owner: data.owner,
        repo: data.repo,
        headSha: data.headSha,
      });
    } else {
      const authorSurface =
        prNumbers.length > 0 ? await createSurface(prNumbers[0] ?? 0) : probeSurface;
      row = await authorHeadCiIfFactsChanged({
        cfg,
        pool,
        prSurface: authorSurface,
        row,
        author: options?.author,
      });
    }
  } catch (error) {
    logWarn("ci_projection_author_failed", {
      owner: data.owner,
      repo: data.repo,
      headSha: data.headSha,
      ...errorLogFields(error),
      ...classifiedFailureLogFields(classifyFailure(error, { phase: "ci_summary" })),
    });
  }

  if (prNumbers.length === 0) {
    if (listing.retryNeeded) {
      await scheduleCiProjectionRetry({
        pool,
        boss,
        data,
        version: row.version,
        reason: "pending_refresh",
      });
      return;
    }
    await finishNoPrHead({ pool, data, row });
    return;
  }

  const resolvedBotIdentity =
    options?.botIdentity ??
    (options?.createSurface == null
      ? await productionInstallationSurface.botIdentity(cfg)
      : undefined);

  const prResults: CiProjectionPrResult[] = [];
  const notFoundPrNumbers: number[] = [];
  for (const prNumber of prNumbers) {
    const prSurface = await createSurface(prNumber);
    const result = await projectOnePr({
      cfg,
      pool,
      boss,
      data,
      row,
      prNumber,
      prSurface,
      botIdentity: resolvedBotIdentity,
    });
    prResults.push(result);
    if (result === "not_found") notFoundPrNumbers.push(prNumber);
  }
  if (notFoundPrNumbers.length > 0) {
    await removePrNumbersForHead(pool, data.owner, data.repo, data.headSha, notFoundPrNumbers);
  }

  const aggregate = aggregatePrResults(prResults);
  const latest = await loadPrHeadCiState(pool, data.owner, data.repo, data.headSha);
  const versionMoved = latest != null && latest.version > row.version;
  if (versionMoved) {
    await requestHeadCiProjection(boss, stripRetryAttempt(data), { kind: "debounced" });
    return;
  }
  if (aggregate === "retry" || listing.retryNeeded) {
    await scheduleCiProjectionRetry({
      pool,
      boss,
      data,
      version: row.version,
      reason: aggregate === "retry" ? "pr_projection" : "pending_refresh",
    });
    return;
  }

  if (latest?.projectionRepairPending === true) {
    await clearProjectionRepairPending(pool, data.owner, data.repo, data.headSha);
    logDebug("ci_projection_repair_cleared", {
      owner: data.owner,
      repo: data.repo,
      headSha: data.headSha,
      result: aggregate,
    });
  }
}
