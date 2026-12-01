import { productionInstallationSurface } from "../installationSurface.ts";
import { unfencedSurface } from "../writeFence.ts";
import { createPublishContext } from "../publishOnce.ts";
import {
  type Config,
  REVIEW_SUMMARY_SENTINEL,
  TRIAGE_SUMMARY_SENTINEL,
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
} from "../../github/sharedRateLimitCircuit.ts";
import {
  injectVerificationFailureIntoCiCell,
  renderVerificationFailureBlock,
  applyCiProjectionBodyUpdate,
  decideCiProjectionBodyUpdate,
  renderCiRollupMarker,
  replaceCiRollupMarkerIfNewer,
  renderCiSummaryCell,
  shouldRenderCiSummaryRow,
  formatReviewActionLineCiStatus,
} from "../../review/ci/ciSummaryCell.ts";
import type { CiSummaryAuthor } from "../../review/ci/ciAuthor.ts";
import { ciSummaryFromFacts, headCiFactsAreComplete } from "../../review/ci/ciFacts.ts";
import {
  parseReviewMetaFromCommentBody,
  parseProgressRevisionState,
} from "../../review/run/commentMarkers.ts";
import { captureCiStateChanged } from "../../analytics/workCompleted.ts";
import { authorHeadCiIfFactsChanged } from "../ciAuthoring.ts";
import { reviewVerdict, asTerminalOwnCheckStatus } from "../reviewVerdict.ts";
import { requestHeadCiProjection } from "../ciProjection.ts";
import {
  asPrNumbers,
  clearProjectionRepairPending,
  headCiListingPhase,
  listPrNumbersForHeadFromWorkItems,
  listTerminalReviewsForHead,
  loadPrHeadCiState,
  newestHeadShaForResource,
  refreshPrHeadCiFromGithubSnapshot,
  seedPrHeadCiStateFromSnapshot,
  storePrNumbersForHead,
  type PrHeadCiStateRow,
} from "../prHeadCiState.ts";

import { getProgressCommentOwner } from "../publishRecordRepository.ts";
import { getWorkItemCore } from "../workItemStateRepository.ts";
import { prResourceKey, type CiProjectionJobData } from "../types.ts";
import { errorMessage } from "../../errors/errorMessage.ts";
import {
  loadGithubCapabilityObservation,
  loadGithubCiSourceAvailability,
  recordGithubCiSourceRead,
  recordGithubCapabilityDenial,
  saveGithubCapabilityObservation,
  nextGithubCapabilityObservationGeneration,
  type GithubCiSourceAvailability,
} from "../githubCapabilityRepository.ts";
import {
  capabilityObservationUnconfirmed,
  createReviewCapabilityPolicy,
  unknownInstallationCapabilities,
} from "../../github/installationCapabilities.ts";
import type { CiStatusSourcesResult } from "../../github/ciStatus.ts";
import { ciSourcesComplete } from "../../review/ci/ciFacts.ts";

const SUMMARY_SENTINELS = [REVIEW_SUMMARY_SENTINEL, ...LEGACY_REVIEW_SUMMARY_SENTINELS] as const;

const PENDING_CI_REFRESH_RETRY_SECONDS = 5;

export type CiProjectionSurfaceFactory = (prNumber: number) => Promise<PrSurface>;

export type CiProjectionPrResult = "current" | "updated" | "retry" | "irrelevant";

async function resolvePrNumbers(params: {
  readonly pool: Pool;
  readonly owner: string;
  readonly repo: string;
  readonly headSha: string;
  readonly stored: unknown;
  readonly listPulls: () => Promise<readonly { readonly number: number }[]>;
}) {
  const stored = asPrNumbers(params.stored);
  const fromWork = await listPrNumbersForHeadFromWorkItems(
    params.pool,
    params.owner,
    params.repo,
    params.headSha,
  );
  const pulls = await params.listPulls();
  return ((pinnedReturn: number[] | Promise<number[]>) => pinnedReturn)([
    ...new Set([...stored, ...fromWork, ...pulls.map((pull) => pull.number).filter((n) => n > 0)]),
  ]);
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

async function verificationFailureActive(pool: Pool, resourceKey: string, headSha: string) {
  const detail = await createPublishContext(pool, {
    resourceKey: resourceKey,
    reviewLens: VERIFICATION_PUBLISH_LENS,
  }).latest("verification_failure");
  if (detail == null) return ((pinnedReturn: boolean | Promise<boolean>) => pinnedReturn)(false);
  if (detail.active === false)
    return ((pinnedReturn: boolean | Promise<boolean>) => pinnedReturn)(false);
  return ((pinnedReturn: boolean | Promise<boolean>) => pinnedReturn)(detail.headSha === headSha);
}

function renderProjectedCell(row: PrHeadCiStateRow, injectFailure: boolean) {
  const rendered = ciSummaryFromFacts(row.checks, row.version, row.authored, {
    checkRunsComplete: headCiFactsAreComplete(row.rollup),
    sourceAvailability: row.sourceAvailability,
  });
  if (!shouldRenderCiSummaryRow(rendered.summary))
    return ((pinnedReturn: string | null) => pinnedReturn)(null);
  let cell = renderCiSummaryCell(rendered.summary, row.headSha, rendered.version);
  if (injectFailure)
    cell = injectVerificationFailureIntoCiCell(cell, renderVerificationFailureBlock());
  return ((pinnedReturn: string | null) => pinnedReturn)(cell);
}

function projectedActionPhrase(row: PrHeadCiStateRow) {
  const rendered = ciSummaryFromFacts(row.checks, row.version, row.authored, {
    checkRunsComplete: headCiFactsAreComplete(row.rollup),
    sourceAvailability: row.sourceAvailability,
  });
  return ((pinnedReturn: string) => pinnedReturn)(formatReviewActionLineCiStatus(rendered.summary));
}

async function patchTriageRollupComments(params: {
  readonly comments: readonly PrConversationComment[];
  readonly prSurface: PrSurface;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly version: number;
  readonly rollup: PrHeadCiStateRow["rollup"];
}) {
  const nextMarker = renderCiRollupMarker(params.headSha, params.version, params.rollup);
  const targets = params.comments.filter((comment) =>
    comment.body.startsWith(TRIAGE_SUMMARY_SENTINEL),
  );
  let updated = false;
  for (const comment of targets) {
    const writeBody = replaceCiRollupMarkerIfNewer(
      comment.body,
      nextMarker,
      params.headSha,
      params.version,
    );
    if (writeBody == null) continue;
    try {
      await params.prSurface.editComment(comment.id, writeBody);
      updated = true;
    } catch (error) {
      logWarn("ci_projection_triage_rollup_failed", {
        owner: params.owner,
        repo: params.repo,
        pr: params.prNumber,
        commentId: comment.id,
        message: errorMessage(error),
      });
      return ((
        pinnedReturn: ("updated" | "current" | "retry") | Promise<"updated" | "current" | "retry">,
      ) => pinnedReturn)("retry");
    }
  }
  return ((
    pinnedReturn: ("updated" | "current" | "retry") | Promise<"updated" | "current" | "retry">,
  ) => pinnedReturn)(updated ? "updated" : "current");
}

function findHeadSummaryComments(comments: readonly PrConversationComment[], headSha: string) {
  return ((pinnedReturn: PrConversationComment[]) => pinnedReturn)(
    comments.filter((comment) => {
      if (!SUMMARY_SENTINELS.some((sentinel) => comment.body.startsWith(sentinel))) return false;
      const meta = parseReviewMetaFromCommentBody(comment.body);
      return meta?.headSha === headSha;
    }),
  );
}

async function findSupersededSummaryComment(params: {
  readonly pool: Pool;
  readonly prSurface: PrSurface;
  readonly comments: readonly PrConversationComment[];
  readonly headSha: string;
}) {
  const latest = params.comments
    .filter((comment) => SUMMARY_SENTINELS.some((sentinel) => comment.body.startsWith(sentinel)))
    .at(-1);
  if (latest == null)
    return ((
      pinnedReturn:
        | (PrConversationComment | "retry" | null)
        | Promise<PrConversationComment | "retry" | null>,
    ) => pinnedReturn)(null);
  const meta = parseReviewMetaFromCommentBody(latest.body);
  if (meta == null || meta.headSha === params.headSha)
    return ((
      pinnedReturn:
        | (PrConversationComment | "retry" | null)
        | Promise<PrConversationComment | "retry" | null>,
    ) => pinnedReturn)(null);

  const workItemId = parseProgressRevisionState(latest.body)?.workItemId;
  if (workItemId == null)
    return ((
      pinnedReturn:
        | (PrConversationComment | "retry" | null)
        | Promise<PrConversationComment | "retry" | null>,
    ) => pinnedReturn)(null);
  const owner = await getWorkItemCore(params.pool, workItemId);
  if (owner == null || asTerminalOwnCheckStatus(owner.status) == null)
    return ((
      pinnedReturn:
        | (PrConversationComment | "retry" | null)
        | Promise<PrConversationComment | "retry" | null>,
    ) => pinnedReturn)(null);

  let prHead: string;
  try {
    prHead = await params.prSurface.getHeadSha();
  } catch (error) {
    logWarn("ci_projection_pr_head_failed", {
      headSha: params.headSha,
      commentId: latest.id,
      message: errorMessage(error),
    });
    return ((
      pinnedReturn:
        | (PrConversationComment | "retry" | null)
        | Promise<PrConversationComment | "retry" | null>,
    ) => pinnedReturn)("retry");
  }
  return ((
    pinnedReturn:
      | (PrConversationComment | "retry" | null)
      | Promise<PrConversationComment | "retry" | null>,
  ) => pinnedReturn)(prHead === params.headSha ? latest : null);
}

function aggregatePrResults(results: readonly CiProjectionPrResult[]) {
  if (results.some((result) => result === "retry"))
    return ((pinnedReturn: CiProjectionPrResult) => pinnedReturn)("retry");
  if (results.some((result) => result === "updated"))
    return ((pinnedReturn: CiProjectionPrResult) => pinnedReturn)("updated");
  if (results.length > 0 && results.every((result) => result === "irrelevant"))
    return ((pinnedReturn: CiProjectionPrResult) => pinnedReturn)("irrelevant");
  if (results.some((result) => result === "current"))
    return ((pinnedReturn: CiProjectionPrResult) => pinnedReturn)("current");
  return ((pinnedReturn: CiProjectionPrResult) => pinnedReturn)("irrelevant");
}

async function projectOnePr(params: {
  readonly cfg: Config;
  readonly pool: Pool;
  readonly boss: PgBoss;
  readonly data: CiProjectionJobData;
  readonly row: PrHeadCiStateRow;
  readonly prNumber: number;
  readonly prSurface: PrSurface;
}) {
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

  const [, injectFailure, commentsResult] = await Promise.all([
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
    verificationFailureActive(params.pool, resourceKey, params.data.headSha),
    params.prSurface.listConversationComments().then(
      (result) => ({ ok: true as const, comments: result.comments }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  ]);
  const nextCell = renderProjectedCell(params.row, injectFailure);
  const actionPhrase = projectedActionPhrase(params.row);

  if (!commentsResult.ok) {
    logWarn("ci_projection_list_comments_failed", {
      owner: params.data.owner,
      repo: params.data.repo,
      pr: params.prNumber,
      message: errorMessage(commentsResult.error),
    });
    return ((pinnedReturn: CiProjectionPrResult | Promise<CiProjectionPrResult>) => pinnedReturn)(
      "retry",
    );
  }
  const comments = commentsResult.comments;

  const triageResult = await patchTriageRollupComments({
    comments,
    prSurface: params.prSurface,
    owner: params.data.owner,
    repo: params.data.repo,
    prNumber: params.prNumber,
    headSha: params.data.headSha,
    version: params.row.version,
    rollup: params.row.rollup,
  });
  if (triageResult === "retry")
    return ((pinnedReturn: CiProjectionPrResult | Promise<CiProjectionPrResult>) => pinnedReturn)(
      "retry",
    );

  const noGateResult = staleHead
    ? "irrelevant"
    : triageResult === "updated"
      ? "updated"
      : "current";
  if (nextCell == null)
    return ((pinnedReturn: CiProjectionPrResult | Promise<CiProjectionPrResult>) => pinnedReturn)(
      noGateResult,
    );

  let targets = staleHead ? [] : findHeadSummaryComments(comments, params.data.headSha);
  let supersededHead = false;
  if (targets.length === 0) {
    const superseded = await findSupersededSummaryComment({
      pool: params.pool,
      prSurface: params.prSurface,
      comments,
      headSha: params.data.headSha,
    });
    if (superseded === "retry")
      return ((pinnedReturn: CiProjectionPrResult | Promise<CiProjectionPrResult>) => pinnedReturn)(
        "retry",
      );
    if (superseded == null)
      return ((pinnedReturn: CiProjectionPrResult | Promise<CiProjectionPrResult>) => pinnedReturn)(
        noGateResult,
      );
    targets = [superseded];
    supersededHead = true;
  }

  let sawUpdate = triageResult === "updated";
  let sawCurrent = triageResult === "current";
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
            latestBody = reread.find((entry) => entry.id === comment.id)?.body;
          }
        }
      } else {
        const reread = (await params.prSurface.listConversationComments()).comments;
        latestBody = reread.find((entry) => entry.id === comment.id)?.body;
      }
    } catch (error) {
      logWarn("ci_projection_reread_failed", {
        owner: params.data.owner,
        repo: params.data.repo,
        pr: params.prNumber,
        commentId: comment.id,
        message: errorMessage(error),
      });
      return ((pinnedReturn: CiProjectionPrResult | Promise<CiProjectionPrResult>) => pinnedReturn)(
        "retry",
      );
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
      return ((pinnedReturn: CiProjectionPrResult | Promise<CiProjectionPrResult>) => pinnedReturn)(
        "retry",
      );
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
      logWarn("ci_projection_edit_failed", {
        owner: params.data.owner,
        repo: params.data.repo,
        pr: params.prNumber,
        commentId: comment.id,
        message: errorMessage(error),
      });
      return ((pinnedReturn: CiProjectionPrResult | Promise<CiProjectionPrResult>) => pinnedReturn)(
        "retry",
      );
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

  if (sawUpdate)
    return ((pinnedReturn: CiProjectionPrResult | Promise<CiProjectionPrResult>) => pinnedReturn)(
      "updated",
    );
  if (sawCurrent)
    return ((pinnedReturn: CiProjectionPrResult | Promise<CiProjectionPrResult>) => pinnedReturn)(
      "current",
    );
  return ((pinnedReturn: CiProjectionPrResult | Promise<CiProjectionPrResult>) => pinnedReturn)(
    "irrelevant",
  );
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
}) {
  const phase = headCiListingPhase(params.row);
  if (phase === "none")
    return ((pinnedReturn: (PrHeadCiStateRow | null) | Promise<PrHeadCiStateRow | null>) =>
      pinnedReturn)(params.row);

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
      return ((pinnedReturn: (PrHeadCiStateRow | null) | Promise<PrHeadCiStateRow | null>) =>
        pinnedReturn)(null);
    }
    logWarn("ci_projection_pending_refresh_failed", {
      owner: params.data.owner,
      repo: params.data.repo,
      headSha: params.data.headSha,
      message,
    });
    await requestHeadCiProjection(params.boss, params.data, {
      kind: "after",
      seconds: PENDING_CI_REFRESH_RETRY_SECONDS,
    });
    return ((pinnedReturn: (PrHeadCiStateRow | null) | Promise<PrHeadCiStateRow | null>) =>
      pinnedReturn)(params.row);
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
  if (params.availability == null)
    return ((pinnedReturn: (PrHeadCiStateRow | null) | Promise<PrHeadCiStateRow | null>) =>
      pinnedReturn)(listedRow);
  for (const source of ["checks", "statuses"] as const) {
    const detail = snapshot.sources?.[source];
    await recordGithubCiSourceRead(params.pool, {
      ...params.data,
      source,
      generation: params.availability.generation,
      access:
        detail?.access ??
        (params.availability[source].access === "denied" ? "denied" : "available"),
      complete:
        detail?.complete ??
        (source === "checks"
          ? snapshot.checkRunsComplete !== false
          : snapshot.legacyStatusesComplete !== false),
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
    await requestHeadCiProjection(params.boss, params.data, {
      kind: "after",
      seconds: PENDING_CI_REFRESH_RETRY_SECONDS,
    });
  }
  return ((pinnedReturn: (PrHeadCiStateRow | null) | Promise<PrHeadCiStateRow | null>) =>
    pinnedReturn)(scopedRow);
}

function withSourceAvailability(
  row: PrHeadCiStateRow,
  sourceAvailability: GithubCiSourceAvailability,
) {
  return ((pinnedReturn: PrHeadCiStateRow) => pinnedReturn)({
    ...row,
    sourceAvailability,
    rollup:
      !ciSourcesComplete(sourceAvailability) && (row.rollup === "passing" || row.rollup === "none")
        ? "unknown"
        : row.rollup,
  });
}

export async function executeCiProjectionJob(
  cfg: Config,
  pool: Pool,
  boss: PgBoss,
  data: CiProjectionJobData,
  options?: {
    readonly createSurface?: CiProjectionSurfaceFactory;
    readonly author?: CiSummaryAuthor;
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
  const probeSurface = await createSurface(asPrNumbers(row?.prNumbers)[0] ?? 0);
  const prNumbers = await resolvePrNumbers({
    pool,
    owner: data.owner,
    repo: data.repo,
    headSha: data.headSha,
    stored: row?.prNumbers,
    listPulls: () => probeSurface.listPullsForHead(data.headSha),
  });
  if (prNumbers.length > 0) {
    await storePrNumbersForHead(pool, data.owner, data.repo, data.headSha, prNumbers);
  }
  if (observation != null) {
    scopedAvailability ??= await loadGithubCiSourceAvailability(pool, data);
    row = await loadPrHeadCiState(pool, data.owner, data.repo, data.headSha);
    if (row != null) row = withSourceAvailability(row, scopedAvailability);
  }

  row = await applyGithubCiListingIfNeeded({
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
  if (row == null) return;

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
      message: errorMessage(error),
    });
  }

  if (prNumbers.length === 0) {
    logDebug("ci_projection_no_prs", {
      owner: data.owner,
      repo: data.repo,
      headSha: data.headSha,
      version: row.version,
    });
    if (row.projectionRepairPending) {
      logWarn("ci_projection_repair_unreachable", {
        owner: data.owner,
        repo: data.repo,
        headSha: data.headSha,
        reason: "no_prs",
      });
      await clearProjectionRepairPending(pool, data.owner, data.repo, data.headSha);
    }
    return;
  }

  const prResults: CiProjectionPrResult[] = [];
  for (const prNumber of prNumbers) {
    const prSurface = await createSurface(prNumber);
    prResults.push(
      await projectOnePr({
        cfg,
        pool,
        boss,
        data,
        row,
        prNumber,
        prSurface,
      }),
    );
  }

  const aggregate = aggregatePrResults(prResults);
  const latest = await loadPrHeadCiState(pool, data.owner, data.repo, data.headSha);
  const versionMoved = latest != null && latest.version > row.version;
  if (aggregate === "retry" || versionMoved) {
    await requestHeadCiProjection(boss, data, { kind: "debounced" });
    return;
  }

  if (
    latest?.projectionRepairPending === true &&
    (aggregate === "current" || aggregate === "updated" || aggregate === "irrelevant")
  ) {
    await clearProjectionRepairPending(pool, data.owner, data.repo, data.headSha);
    logDebug("ci_projection_repair_cleared", {
      owner: data.owner,
      repo: data.repo,
      headSha: data.headSha,
      result: aggregate,
    });
  }
}
