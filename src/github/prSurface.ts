import * as v from "valibot";
import type { OperationIntentRow } from "../agentWork/operationIntentRepository.ts";
import type { OperationIntentRecovery } from "../agentWork/publishOnce.ts";
import type { PrResource, ReplyTarget } from "../agentWork/types.ts";
import { isUnfencedSurface, type SurfaceFence } from "../agentWork/writeFence.ts";
import type { CiCheckRunSnapshot, CiLegacyStatus } from "../review/ci.ts";
import type { ReviewThreadComment } from "../review/run/reviewPriorFeedback.ts";
import type { EgressGateway } from "../security/contracts.ts";
import type { Config, GithubReactionContent } from "../settings/index.ts";
import type { InstallationToken } from "./installationToken.ts";
import type { GitHubTokenBroker } from "./tokenBrokerContracts.ts";
import type {
  CiStatusSourcesResult,
  DownloadActionsJobLogsResult,
  ListCommitCompareFilesResult,
  ListFailingActionsJobsResult,
} from "./ciStatus.ts";
import type { ReviewCapabilityPolicy } from "./installationCapabilities.ts";
import type {
  ListPullRequestFilesLimits,
  ListPullRequestFilesResult,
  PullRequestForFileList,
} from "./listPullRequestFiles.ts";
import { createPrSurfaceImpl } from "./prSurfaceImpl.ts";
import { withPrSurfaceMutationBoundary } from "./prSurfaceMutation.ts";
import type { InlineReviewComment, ReviewCheckRunConclusion } from "./reviewPublish.ts";
import type {
  ListReviewThreadResolutionResult,
  ReviewThreadSnapshot,
} from "./reviewThreadResolution.ts";

export { withPrSurfaceMutationBoundary } from "./prSurfaceMutation.ts";

export type AcknowledgementTarget =
  | { readonly kind: "pr"; readonly prNumber: number }
  | { readonly kind: "issueComment"; readonly commentId: number }
  | { readonly kind: "reviewComment"; readonly commentId: number };

export type PullRequestHeadResolution = {
  readonly headSha: string;
  readonly pullRequest: PullRequestForFileList;
};

export type PostedReply = { readonly commentId: number };
export type IssueCommentRef = { readonly id: number; readonly url: string; readonly body?: string };
export type ProgressCommentUpsert = { readonly id: number; readonly updated: boolean };
export type PrReviewComment = ReviewThreadComment & { readonly authorLogin: string };
export type ListReviewCommentsResult = {
  readonly comments: readonly PrReviewComment[];
  readonly truncated: boolean;
};
export type PrReviewState =
  | "APPROVED"
  | "CHANGES_REQUESTED"
  | "COMMENTED"
  | "DISMISSED"
  | "PENDING";

export type ThreadBatchReview = {
  readonly body: string;
  readonly event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
  readonly comments?: readonly InlineReviewComment[];
  readonly commitId?: string;
};

export type PrReview = {
  readonly id: number;
  readonly userId: number | null;
  readonly authorLogin: string | null;
  readonly body: string | null;
  readonly commitId: string | null;
  readonly htmlUrl: string;
  readonly state: PrReviewState;
};

export type ReviewCommitStatusParams = {
  readonly state: "success" | "failure" | "error" | "pending";
  readonly description: string;
  readonly targetUrl?: string;
};
export type PublishedBatch = { readonly reviewId: number; readonly reviewUrl: string };
export type CheckRef = { readonly id: number; readonly url: string | null };
export type ReviewCheckOutcome = {
  readonly checkRunId: number;
  readonly conclusion: ReviewCheckRunConclusion;
  readonly summary: string;
  readonly detailsUrl?: string;
  readonly name?: string;
};
export type CiStatusSnapshot = {
  readonly checkRuns: readonly CiCheckRunSnapshot[];
  readonly checkRunsComplete?: boolean;
  readonly legacyStatuses: readonly CiLegacyStatus[];
  readonly legacyStatusesComplete?: boolean;
  readonly sources?: CiStatusSourcesResult["sources"];
};
export type PrConversationComment = {
  readonly id: number;
  readonly inReplyToId: number | null;
  readonly authorLogin: string;
  readonly body: string;
};
export type ListConversationCommentsResult = {
  readonly comments: readonly PrConversationComment[];
  readonly truncated: boolean;
};
export type PushedCommitSummary = { readonly sha: string; readonly subject: string };
export type GithubUserProfile = {
  readonly id: number;
  readonly login: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly type: string;
};
export type PullRequestUpdate = { readonly title: string; readonly body: string };

export type PrSurfaceMutation = {
  readonly operationKey: string;
  readonly mutationKind: string;
  readonly detail?: Record<string, unknown>;
  readonly recover?: (
    intent: OperationIntentRow,
    publishRecordId: string | null,
  ) => Promise<OperationIntentRecovery<unknown>>;
  readonly allowsUndefinedResult?: boolean;
  readonly decodeResult: (value: unknown) => unknown;
};

export type PrSurfaceMutationBoundary = {
  readonly signal: AbortSignal;
  readonly confirmLeaseHeld: () => Promise<void>;
  readonly run: (mutation: PrSurfaceMutation, mutate: () => Promise<unknown>) => Promise<unknown>;
};

export type CreatePrSurfaceParams = PrResource & {
  readonly cfg: Pick<Config, "github">;
  readonly installationId: number;
  readonly repoId?: number;
  readonly installation?: InstallationToken;
  readonly capabilities?: ReviewCapabilityPolicy;
  readonly tokenResolver?: () => Promise<InstallationToken>;
  readonly tokenBroker?: GitHubTokenBroker;
  readonly egress?: EgressGateway;
};

export type FencedPrSurfaceParams = CreatePrSurfaceParams & {
  readonly mutationBoundary: SurfaceFence;
};

export type PrSurfaceMutationMethods = {
  setAcknowledgementReaction(
    targets: readonly AcknowledgementTarget[],
    kind: GithubReactionContent,
  ): Promise<void>;
  replyAt(target: ReplyTarget, body: string): Promise<PostedReply>;
  upsertProgressComment(
    body: string,
    sentinel: string,
    knownExisting?: IssueCommentRef | null,
  ): Promise<ProgressCommentUpsert>;
  editComment(commentId: number, body: string): Promise<void>;
  setReviewCommitStatus(headSha: string, params: ReviewCommitStatusParams): Promise<void>;
  publishThreadBatch(review: ThreadBatchReview): Promise<PublishedBatch>;
  dismissPullRequestReview(params: {
    readonly reviewId: number;
    readonly message: string;
  }): Promise<void>;
  resolveInlineReviewThread(threadId: string): Promise<void>;
  unresolveInlineReviewThread(threadId: string): Promise<void>;
  setLabels(labels: readonly string[]): Promise<void>;
  startReviewCheck(headSha: string, externalId: string, summary?: string): Promise<CheckRef>;
  finishReviewCheck(outcome: ReviewCheckOutcome): Promise<void>;
  editReviewComment(commentId: number, body: string): Promise<boolean>;
  updatePullRequest(
    update: PullRequestUpdate,
    operationMarker?: string,
  ): Promise<{ readonly prNumber: number }>;
};

export type PrSurfaceReadMethods = PrResource & {
  readonly capabilities?: ReviewCapabilityPolicy;
  getHead(): Promise<PullRequestHeadResolution>;
  getHeadSha(): Promise<string>;
  getBotLogin(): Promise<string>;
  findProgressComment(sentinel: string): Promise<IssueCommentRef | null>;
  resolveProgressComment(
    sentinel: string,
    hintCommentId?: number | null,
  ): Promise<IssueCommentRef | null>;
  listReviewComments(): Promise<ListReviewCommentsResult>;
  listPullRequestReviews(): Promise<readonly PrReview[]>;
  listInlineReviewThreads(): Promise<ListReviewThreadResolutionResult>;
  getReviewThread(threadNodeId: string): Promise<ReviewThreadSnapshot | null>;
  listChangedFiles(
    caps: ListPullRequestFilesLimits,
    pullRequest?: PullRequestForFileList,
  ): Promise<ListPullRequestFilesResult>;
  listCommitCompareFiles(base: string, head: string): Promise<ListCommitCompareFilesResult>;
  getLabels(): Promise<readonly string[]>;
  findReviewCheck(headSha: string, externalId: string): Promise<CheckRef | null>;
  getCiStatus(headSha: string): Promise<CiStatusSnapshot>;
  getReviewCommitStatuses?(headSha: string): Promise<readonly CiLegacyStatus[]>;
  listPullsForHead(headSha: string): Promise<readonly { readonly number: number }[]>;
  listFailingActionsJobs(headSha: string): Promise<ListFailingActionsJobsResult>;
  downloadActionsJobLogs(jobId: number): Promise<DownloadActionsJobLogsResult>;
  gitCredentialAuth(): Promise<{ readonly token: string; readonly expiresAtTs: number }>;
  listConversationComments(): Promise<ListConversationCommentsResult>;
  listPushedCommits(): Promise<readonly PushedCommitSummary[]>;
  lookupGitHubUser(userId: number): Promise<GithubUserProfile | null>;
};

export type PrSurface = PrSurfaceReadMethods & PrSurfaceMutationMethods;

export function createPrSurface(params: FencedPrSurfaceParams): PrSurface {
  const mutationBoundary = isUnfencedSurface(params.mutationBoundary)
    ? undefined
    : params.mutationBoundary;
  const { mutationBoundary: _fence, ...rest } = params;
  const surface = createPrSurfaceImpl(rest);
  return mutationBoundary == null
    ? surface
    : withPrSurfaceMutationBoundary(surface, mutationBoundary);
}

export function extractPullRequestBaseSha(pullRequest: unknown): string | null {
  const parsed = v.safeParse(
    v.object({ base: v.object({ sha: v.pipe(v.string(), v.regex(/^[0-9a-f]{40,64}$/)) }) }),
    pullRequest,
  );
  return parsed.success ? parsed.output.base.sha : null;
}

export function prReviewState(value: unknown): PrReviewState {
  switch (value) {
    case "APPROVED":
    case "CHANGES_REQUESTED":
    case "COMMENTED":
    case "DISMISSED":
    case "PENDING":
      return value;
    default:
      return "COMMENTED";
  }
}

export function prReviewStateFromEvent(
  event: ThreadBatchReview["event"],
): Exclude<PrReviewState, "DISMISSED" | "PENDING"> {
  switch (event) {
    case "APPROVE":
      return "APPROVED";
    case "REQUEST_CHANGES":
      return "CHANGES_REQUESTED";
    case "COMMENT":
      return "COMMENTED";
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

export function findCommentIdByMarker<T extends PrConversationComment>(
  comments: readonly T[],
  marker: string,
  predicate?: (comment: T) => boolean,
): number | null {
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const comment = comments[i];
    if (
      comment != null &&
      comment.body.includes(marker) &&
      (predicate == null || predicate(comment))
    ) {
      return comment.id;
    }
  }
  return null;
}

export async function findPublishedThreadBatch(
  surface: Pick<PrSurface, "getBotLogin" | "listPullRequestReviews">,
  marker: string,
  commitId?: string,
): Promise<PublishedBatch | null> {
  const botLogin = await surface.getBotLogin();
  const reviews = await surface.listPullRequestReviews();
  for (let i = reviews.length - 1; i >= 0; i -= 1) {
    const review = reviews[i];
    if (
      review != null &&
      typeof review.body === "string" &&
      review.authorLogin === botLogin &&
      review.body.includes(marker) &&
      (commitId == null || review.commitId === commitId)
    ) {
      return { reviewId: review.id, reviewUrl: review.htmlUrl };
    }
  }
  return null;
}
