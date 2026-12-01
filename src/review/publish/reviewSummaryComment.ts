import { createPublishContext } from "../../agentWork/publishOnce.ts";
import type { Pool, PoolClient } from "pg";
import { withSessionLock } from "../../db/sessionLock.ts";
import {
  claimSummaryCommentCreation,
  getProgressCommentOwner,
  getProgressCommentRevision,
  getProgressStubPostedAtMs,
  getSummaryCommentGithubId,
} from "../../agentWork/publishRecordRepository.ts";
import { logWarn } from "../../evlog.ts";
import { AppError } from "../../errors/appError.ts";
import type { IssueCommentRef, PrSurface } from "../../github/prSurface.ts";
import {
  POSTGRES_LOCK_TIMEOUT_MS,
  REVIEW_PUBLISH_TRANSIENT_RETRY_DELAYS_MS,
  type AnyReviewLens,
} from "../../settings/index.ts";
import { parseProgressRevisionState, withProgressRevisionComment } from "../run/commentMarkers.ts";
import { REVIEW_SUMMARY_SENTINEL } from "../reviewSchema.ts";
import { errorMessage } from "../../errors/errorMessage.ts";
import type {
  InstallationOperation,
  ReviewCapabilityPolicy,
} from "../../github/installationCapabilities.ts";

function capabilityNotice(policy: ReviewCapabilityPolicy | undefined) {
  if (!policy) return ((pinnedReturn: string | null) => pinnedReturn)(null);
  const unavailable = (operation: InstallationOperation) =>
    policy.access(operation) !== "available";
  const surfaces: string[] = [];
  for (const [name, read, write] of [
    ["Checks", "checksRead", "checksWrite"],
    ["commit statuses", "statusesRead", "statusesWrite"],
  ] as const) {
    const missingRead = unavailable(read);
    const missingWrite = unavailable(write);
    if (missingRead || missingWrite) {
      surfaces.push(
        `${name} ${missingRead && missingWrite ? "read/write" : missingRead ? "read" : "write"}`,
      );
    }
  }
  if (unavailable("actionsRead")) surfaces.push("Actions logs");
  if (unavailable("labelsRead") || unavailable("labelsWrite")) surfaces.push("labels");
  if (unavailable("reactionsWrite")) surfaces.push("reactions");
  if (!surfaces.length) return ((pinnedReturn: string | null) => pinnedReturn)(null);
  return ((pinnedReturn: string | null) => pinnedReturn)(
    [
      "<details>",
      "<summary>Limited permissions</summary>",
      "",
      "Unavailable for this review:",
      "",
      ...surfaces.map((surface) => `- ${surface}`),
      "",
      "</details>",
    ].join("\n"),
  );
}

export type SummaryCommentCoordination = {
  pool: Pool;
  workItemId: string;
  resourceKey: string;
  leaseEpoch?: number | null;
};

export type RecordPublishStepFn = (
  step: "inline_review" | "summary_comment" | "labels",
  detail?: { githubId?: string | number; meta?: Record<string, unknown> },
) => Promise<void>;

export type RecordPublishStepWithCoordination = RecordPublishStepFn & {
  summaryCommentCoordination?: SummaryCommentCoordination;
};

export function attachSummaryCommentCoordination(
  recordPublishStep: RecordPublishStepFn,
  coordination: SummaryCommentCoordination,
) {
  return ((pinnedReturn: RecordPublishStepWithCoordination) => pinnedReturn)(
    Object.assign(recordPublishStep, { summaryCommentCoordination: coordination }),
  );
}

async function resolveKnownSummaryCommentRef(
  prSurface: PrSurface,
  sentinel: string,
  hintCommentId: number | null | undefined,
) {
  const resolved = await prSurface.resolveProgressComment(sentinel, hintCommentId);
  return ((
    pinnedReturn:
      | ({ id: number; url: string } | null)
      | Promise<{ id: number; url: string } | null>,
  ) => pinnedReturn)(resolved ? { id: resolved.id, url: resolved.url } : null);
}

type ProgressCommentRevision = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
type TickRevision = Exclude<ProgressCommentRevision, 7>;

type SummaryCommentUpsertResult = {
  readonly id: number;
  readonly updated: boolean;
  readonly skipped?: true;
};

type SummaryCommentUpsertParams = {
  pool: Pool | PoolClient;
  workItemId?: string;
  leaseEpoch?: number | null;
  resourceKey: string;
  reviewLens: AnyReviewLens;
  prSurface: PrSurface;
  body: string;
  sentinel: string;
  hintCommentId?: number | null;
  knownExisting?: IssueCommentRef | null;
  alreadyScanned?: boolean;
  progressRevision?: ProgressCommentRevision;
  ciHeadSha?: string;
  ciVersion?: number;
  shouldPublish?: (client: PoolClient) => Promise<boolean>;
};

type RevisionedUpsertParams = Omit<SummaryCommentUpsertParams, "pool" | "progressRevision"> & {
  readonly pool: Pool;
  readonly progressRevision: ProgressCommentRevision;
};

async function upsertSummaryCommentWithoutRevision(params: SummaryCommentUpsertParams) {
  const { pool, workItemId, resourceKey, reviewLens, prSurface, body, sentinel } = params;

  if (params.knownExisting != null) {
    return ((pinnedReturn: SummaryCommentUpsertResult | Promise<SummaryCommentUpsertResult>) =>
      pinnedReturn)(
      prSurface.upsertProgressComment(body, sentinel, {
        id: params.knownExisting.id,
        url: params.knownExisting.url,
      }),
    );
  }

  const storedId = await getSummaryCommentGithubId(pool, resourceKey, reviewLens);
  const hintId = params.hintCommentId ?? storedId ?? null;
  const knownFromStored =
    hintId == null ? null : await resolveKnownSummaryCommentRef(prSurface, sentinel, hintId);
  if (knownFromStored) {
    return ((pinnedReturn: SummaryCommentUpsertResult | Promise<SummaryCommentUpsertResult>) =>
      pinnedReturn)(prSurface.upsertProgressComment(body, sentinel, knownFromStored));
  }

  if (workItemId == null) {
    const scanned = params.alreadyScanned ? null : await prSurface.findProgressComment(sentinel);
    return ((pinnedReturn: SummaryCommentUpsertResult | Promise<SummaryCommentUpsertResult>) =>
      pinnedReturn)(prSurface.upsertProgressComment(body, sentinel, scanned));
  }

  const claimWon =
    params.leaseEpoch == null
      ? await claimSummaryCommentCreation(pool, workItemId, resourceKey, reviewLens)
      : await claimSummaryCommentCreation(
          pool,
          workItemId,
          resourceKey,
          reviewLens,
          params.leaseEpoch,
        );
  if (claimWon) {
    const scanned = params.alreadyScanned ? null : await prSurface.findProgressComment(sentinel);
    return ((pinnedReturn: SummaryCommentUpsertResult | Promise<SummaryCommentUpsertResult>) =>
      pinnedReturn)(prSurface.upsertProgressComment(body, sentinel, scanned));
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      const delay =
        REVIEW_PUBLISH_TRANSIENT_RETRY_DELAYS_MS[attempt - 1] ??
        REVIEW_PUBLISH_TRANSIENT_RETRY_DELAYS_MS.at(-1) ??
        0;
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
    const polledId = await getSummaryCommentGithubId(pool, resourceKey, reviewLens);
    if (polledId == null) continue;
    const knownFromPoll = await resolveKnownSummaryCommentRef(prSurface, sentinel, polledId);
    if (knownFromPoll) {
      return ((pinnedReturn: SummaryCommentUpsertResult | Promise<SummaryCommentUpsertResult>) =>
        pinnedReturn)(prSurface.upsertProgressComment(body, sentinel, knownFromPoll));
    }
  }

  const scanned = await prSurface.findProgressComment(sentinel);
  return ((pinnedReturn: SummaryCommentUpsertResult | Promise<SummaryCommentUpsertResult>) =>
    pinnedReturn)(prSurface.upsertProgressComment(body, sentinel, scanned));
}

type PreparedRevisionUpsert =
  | { readonly kind: "skipped"; readonly result: SummaryCommentUpsertResult }
  | {
      readonly kind: "write";
      readonly body: string;
      readonly hintCommentId?: number | null;
      readonly stubPostedAtMs: number | null;
    };

function skippedRevisionResult(
  currentComment: IssueCommentRef | null,
  hintCommentId?: number | null,
) {
  if (currentComment) {
    return ((pinnedReturn: SummaryCommentUpsertResult) => pinnedReturn)({
      id: currentComment.id,
      updated: false,
      skipped: true,
    });
  }
  if (hintCommentId != null) {
    return ((pinnedReturn: SummaryCommentUpsertResult) => pinnedReturn)({
      id: hintCommentId,
      updated: false,
      skipped: true,
    });
  }
  return ((pinnedReturn: SummaryCommentUpsertResult) => pinnedReturn)({
    id: 0,
    updated: false,
    skipped: true,
  });
}

async function prepareSummaryCommentAtRevision(
  params: Omit<SummaryCommentUpsertParams, "pool" | "progressRevision"> & {
    readonly progressRevision: ProgressCommentRevision;
    readonly currentComment: IssueCommentRef | null;
  },
  client: PoolClient,
) {
  const [progressOwner, storedRevision] = await Promise.all([
    getProgressCommentOwner(client, params.resourceKey, params.reviewLens),
    getProgressCommentRevision(client, params.resourceKey, params.reviewLens),
  ]);
  const currentComment = params.currentComment;
  const bodyRevision = currentComment
    ? parseProgressRevisionState(currentComment.body ?? "")
    : null;
  if (params.shouldPublish && !(await params.shouldPublish(client))) {
    return ((pinnedReturn: PreparedRevisionUpsert | Promise<PreparedRevisionUpsert>) =>
      pinnedReturn)({
      kind: "skipped",
      result: skippedRevisionResult(currentComment, params.hintCommentId),
    });
  }
  if (
    progressOwner != null &&
    params.workItemId != null &&
    progressOwner.workItemId !== params.workItemId
  ) {
    if (params.progressRevision > 0 || (currentComment == null && params.hintCommentId == null)) {
      logWarn("review_progress_skipped_foreign_owner", {
        resourceKey: params.resourceKey,
        reviewLens: params.reviewLens,
        workItemId: params.workItemId,
        ownerWorkItemId: progressOwner.workItemId,
        progressGeneration: progressOwner.generation,
        progressRevision: params.progressRevision,
      });
    }
    return ((pinnedReturn: PreparedRevisionUpsert | Promise<PreparedRevisionUpsert>) =>
      pinnedReturn)({
      kind: "skipped",
      result: skippedRevisionResult(currentComment, params.hintCommentId),
    });
  }
  const storedRevisionForRun =
    storedRevision != null && storedRevision.workItemId === params.workItemId
      ? storedRevision.revision
      : -1;
  const bodyRevisionForRun =
    bodyRevision != null && bodyRevision.workItemId === params.workItemId
      ? bodyRevision.revision
      : -1;
  if (currentComment && bodyRevisionForRun >= params.progressRevision) {
    return ((pinnedReturn: PreparedRevisionUpsert | Promise<PreparedRevisionUpsert>) =>
      pinnedReturn)({
      kind: "skipped",
      result: { id: currentComment.id, updated: false, skipped: true },
    });
  }
  if (storedRevisionForRun > params.progressRevision) {
    return ((pinnedReturn: PreparedRevisionUpsert | Promise<PreparedRevisionUpsert>) =>
      pinnedReturn)({
      kind: "skipped",
      result: skippedRevisionResult(currentComment, params.hintCommentId),
    });
  }

  const stubPostedAtMs =
    params.workItemId != null && params.progressRevision === 0
      ? Date.now()
      : params.workItemId != null
        ? await getProgressStubPostedAtMs(client, params.resourceKey, params.reviewLens)
        : null;

  if (params.workItemId != null) {
    await createPublishContext(client, {
      workItemId: params.workItemId,
      resourceKey: params.resourceKey,
      reviewLens: params.reviewLens,
      step: "progress_comment",
      leaseEpoch: params.leaseEpoch ?? null,
      detail: {
        progressRevision: params.progressRevision,
        ...(stubPostedAtMs != null ? { stubPostedAtMs } : {}),
        ...(params.ciHeadSha != null
          ? { headSha: params.ciHeadSha, version: params.ciVersion ?? 0 }
          : {}),
      },
    }).record();
  }

  return ((pinnedReturn: PreparedRevisionUpsert | Promise<PreparedRevisionUpsert>) => pinnedReturn)(
    {
      kind: "write",
      body: withProgressRevisionComment(params.body, params.progressRevision, params.workItemId),
      hintCommentId: currentComment?.id ?? params.hintCommentId,
      stubPostedAtMs,
    },
  );
}

async function upsertSummaryCommentAtRevision(params: RevisionedUpsertParams) {
  const progressRevision = params.progressRevision;

  return ((pinnedReturn: SummaryCommentUpsertResult | Promise<SummaryCommentUpsertResult>) =>
    pinnedReturn)(
    withSessionLock(
      params.pool,
      { kind: "progress", resourceKey: params.resourceKey, reviewLens: params.reviewLens },
      {
        mode: "wait",
        deadline: performance.now() + POSTGRES_LOCK_TIMEOUT_MS,
        capacityError: (poolMax) =>
          Object.assign(
            new AppError({
              domain: "review",
              kind: "progress_lock_capacity",
              message: "Progress publication needs a pool with at least two connections",
              context: { poolMax },
            }),
            { mutationAccepted: false },
          ),
        timeoutError: Object.assign(
          new AppError({
            domain: "review",
            kind: "progress_lock_timeout",
            message: "Progress publication lock acquisition timed out",
            context: { timeoutMs: POSTGRES_LOCK_TIMEOUT_MS },
          }),
          { mutationAccepted: false },
        ),
        onAcquireError: (error) => {
          throw Object.assign(
            error instanceof AppError
              ? error
              : new AppError({
                  domain: "review",
                  kind: "progress_lock_failed",
                  message: "Progress publication lock acquisition failed",
                  cause: error,
                }),
            { mutationAccepted: false },
          );
        },
        onUnlockError: (error) => {
          logWarn("review_progress_unlock_failed", {
            resourceKey: params.resourceKey,
            reviewLens: params.reviewLens,
            message: errorMessage(error),
          });
        },
      },
      async (client) => {
        let currentComment: IssueCommentRef | null;
        if (params.hintCommentId != null) {
          const resolved = await params.prSurface.resolveProgressComment(
            params.sentinel,
            params.hintCommentId,
          );
          currentComment =
            resolved != null && resolved.body != null
              ? resolved
              : await params.prSurface.findProgressComment(params.sentinel);
        } else {
          currentComment = await params.prSurface.findProgressComment(params.sentinel);
        }
        const prepared = await prepareSummaryCommentAtRevision(
          { ...params, progressRevision, currentComment },
          client,
        );
        if (prepared.kind === "skipped") {
          return prepared.result;
        }
        const result = await upsertSummaryCommentWithoutRevision({
          ...params,
          pool: client,
          body: prepared.body,
          hintCommentId: prepared.hintCommentId,
          knownExisting: currentComment,
          alreadyScanned: true,
        });
        if (params.workItemId != null) {
          await createPublishContext(client, {
            workItemId: params.workItemId,
            resourceKey: params.resourceKey,
            reviewLens: params.reviewLens,
            step: "progress_comment",
            githubId: result.id,
            leaseEpoch: params.leaseEpoch ?? null,
            detail: {
              progressRevision: params.progressRevision,
              updated: result.updated,
              ...(prepared.stubPostedAtMs != null
                ? { stubPostedAtMs: prepared.stubPostedAtMs }
                : {}),
              ...(params.ciHeadSha != null
                ? { headSha: params.ciHeadSha, version: params.ciVersion ?? 0 }
                : {}),
            },
          }).record();
        }
        return result;
      },
    ),
  );
}

export type ReviewSummaryCommentDeps = {
  readonly prSurface: PrSurface;
  readonly reviewLens: AnyReviewLens;
  readonly coordination?: {
    readonly pool: Pool;
    readonly resourceKey: string;
    readonly workItemId?: string;
    readonly leaseEpoch?: number | null;
  };
};

type ReviewSummaryCommentWrite = {
  readonly body: string;
  readonly hintCommentId?: number | null;
  readonly ciHeadSha?: string;
  readonly ciVersion?: number;
  readonly knownExisting?: IssueCommentRef | null;
};

export type ReviewSummaryCommentTick = ReviewSummaryCommentWrite & {
  readonly progressRevision: TickRevision;
  readonly shouldPublish?: (client: PoolClient) => Promise<boolean>;
};

export function createReviewSummaryComment(deps: ReviewSummaryCommentDeps) {
  const write = (
    params: ReviewSummaryCommentWrite & {
      readonly shouldPublish?: ReviewSummaryCommentTick["shouldPublish"];
    },
    progressRevision: ProgressCommentRevision,
  ) => {
    const { coordination } = deps;
    const notice = capabilityNotice(deps.prSurface.capabilities);
    const body = notice == null ? params.body : `${params.body}\n\n${notice}`;
    if (coordination == null) {
      return ((pinnedReturn: Promise<SummaryCommentUpsertResult>) => pinnedReturn)(
        deps.prSurface.upsertProgressComment(
          body,
          REVIEW_SUMMARY_SENTINEL,
          params.knownExisting ?? null,
        ),
      );
    }
    return ((pinnedReturn: Promise<SummaryCommentUpsertResult>) => pinnedReturn)(
      upsertSummaryCommentAtRevision({
        pool: coordination.pool,
        resourceKey: coordination.resourceKey,
        workItemId: coordination.workItemId,
        leaseEpoch: coordination.leaseEpoch,
        reviewLens: deps.reviewLens,
        prSurface: deps.prSurface,
        body,
        sentinel: REVIEW_SUMMARY_SENTINEL,
        hintCommentId: params.hintCommentId,
        progressRevision,
        ciHeadSha: params.ciHeadSha,
        ciVersion: params.ciVersion,
        shouldPublish: params.shouldPublish,
      }),
    );
  };
  return {
    tick: (params: ReviewSummaryCommentTick) => write(params, params.progressRevision),
    conclude: (params: ReviewSummaryCommentWrite) => write(params, 7),
  };
}
