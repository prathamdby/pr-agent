import { getAppBotIdentity, installationOctokit } from "./appAuth.ts";
import type { InstallationToken } from "./appAuth.ts";
import { logDebug, logWarn } from "../evlog.ts";
import { mintInstallationToken, isInstallationTokenNearExpiry } from "./installationToken.ts";
import { downloadActionsJobLogs, listFailingActionsJobsForHead } from "./actionsLogs.ts";
import { listCommitCompareFiles } from "./compareCommitFiles.ts";
import {
  readCiStatusSources,
  listPullsForHead,
  listLegacyCommitStatusesForHeadDetailed,
} from "./ciStatus.ts";
import { fetchPullRequestFiles, type PullRequestForFileList } from "./listPullRequestFiles.ts";
import { isDuplicateCheckRunCreationError } from "./githubErrors.ts";
import { httpStatus } from "./httpStatus.ts";
import {
  createPullRequestReviewWithComments,
  createReviewCheckRun,
  dismissPullRequestReview as dismissGithubPullRequestReview,
  findIssueCommentBySentinel,
  findReviewCheckRunByName,
  listPullRequestLabels,
  resolveVerifiedSummaryCommentRef,
  setPullRequestLabels,
  setReviewCommitStatus,
  updateIssueComment,
  updateReviewCheckRun,
  upsertReviewSummaryComment,
} from "./reviewPublish.ts";
import {
  getReviewThreadSnapshot,
  listReviewThreadResolution,
  resolveReviewThread,
} from "./reviewThreadResolution.ts";
import { stopPaginatedPage } from "./paginateOctokit.ts";
import { sanitizeLogMessage } from "../security/sanitizeLogMessage.ts";
import type { ReplyTarget } from "../agentWork/types.ts";
import {
  COMMENT_PAGINATION_MAX_PAGES,
  COMMENTS_PAGE_SIZE,
  GITHUB_REACTION_EYES,
  GITHUB_REACTION_MINUS_ONE,
  GITHUB_REACTION_PLUS_ONE,
  PR_COMMITS_MAX_PAGES,
  PR_COMMITS_PAGE_SIZE,
  type GithubReactionContent,
} from "../settings/index.ts";
import type {
  AcknowledgementTarget,
  CreatePrSurfaceParams,
  ListReviewCommentsResult,
  ListConversationCommentsResult,
  PrReview,
  PrSurface,
  ReviewCheckOutcome,
  ThreadBatchReview,
} from "./prSurfaceTypes.ts";
import { prReviewState } from "./prSurfaceHelpers.ts";
import { firstOperationIntentMarker } from "./recoverPrSurfaceMutation.ts";
import { errorMessage } from "../errors/errorMessage.ts";
import { AppError } from "../errors/appError.ts";
import {
  isConfirmedCapabilityDenial,
  type InstallationOperation,
} from "./installationCapabilities.ts";

async function listConversationCommentsForPr(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  expiresAtTs?: number,
) {
  const octokit = installationOctokit(token, expiresAtTs);
  const commentPage = { page: 0, truncated: false };
  const rows = await octokit.paginate(
    octokit.rest.issues.listComments,
    { owner, repo, issue_number: prNumber, per_page: COMMENTS_PAGE_SIZE },
    (response, done) =>
      stopPaginatedPage(
        commentPage,
        response.data,
        COMMENTS_PAGE_SIZE,
        COMMENT_PAGINATION_MAX_PAGES,
        done,
      ),
  );
  return ((
    pinnedReturn: ListConversationCommentsResult | Promise<ListConversationCommentsResult>,
  ) => pinnedReturn)({
    comments: rows.map((comment) => ({
      id: comment.id,
      inReplyToId:
        "in_reply_to_id" in comment && typeof comment.in_reply_to_id === "number"
          ? comment.in_reply_to_id
          : null,
      authorLogin: comment.user?.login ?? "unknown",
      body: comment.body ?? "",
    })),
    truncated: commentPage.truncated,
  });
}

async function listPushedCommitsForPr(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  expiresAtTs?: number,
) {
  const octokit = installationOctokit(token, expiresAtTs);
  const commitPage = { page: 0, truncated: false };
  const commits = await octokit.paginate(
    octokit.rest.pulls.listCommits,
    { owner, repo, pull_number: prNumber, per_page: PR_COMMITS_PAGE_SIZE },
    (response, done) =>
      stopPaginatedPage(
        commitPage,
        response.data,
        PR_COMMITS_PAGE_SIZE,
        PR_COMMITS_MAX_PAGES,
        done,
      ),
  );
  return commits.map((commit) => ({
    sha: commit.sha,
    subject: commit.commit.message.split("\n")[0] ?? "",
  }));
}

async function listReviewCommentsForPr(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  expiresAtTs?: number,
) {
  const octokit = installationOctokit(token, expiresAtTs);
  const reviewCommentPage = { page: 0, truncated: false };
  const rows = await octokit.paginate(
    octokit.rest.pulls.listReviewComments,
    { owner, repo, pull_number: prNumber, per_page: COMMENTS_PAGE_SIZE },
    (response, done) =>
      stopPaginatedPage(
        reviewCommentPage,
        response.data,
        COMMENTS_PAGE_SIZE,
        COMMENT_PAGINATION_MAX_PAGES,
        done,
      ),
  );
  const stoppedAtCap = reviewCommentPage.truncated;
  return ((pinnedReturn: ListReviewCommentsResult | Promise<ListReviewCommentsResult>) =>
    pinnedReturn)({
    comments: rows.map((comment) => ({
      id: comment.id,
      inReplyToId: comment.in_reply_to_id ?? null,
      pullRequestReviewId: comment.pull_request_review_id ?? null,
      userId: comment.user?.id ?? null,
      authorLogin: comment.user?.login ?? "unknown",
      authorAssociation: comment.author_association ?? null,
      ...(typeof comment.user?.type === "string" ? { authorType: comment.user.type } : {}),
      ...(typeof comment.created_at === "string" ? { createdAt: comment.created_at } : {}),
      ...(typeof comment.updated_at === "string" ? { updatedAt: comment.updated_at } : {}),
      body: comment.body ?? "",
      path: comment.path ?? null,
      line: comment.line ?? null,
      originalLine: comment.original_line ?? null,
      htmlUrl: comment.html_url,
    })),
    truncated: stoppedAtCap,
  });
}

async function listPullRequestReviewsForPr(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  expiresAtTs?: number,
) {
  const octokit = installationOctokit(token, expiresAtTs);
  const reviewPage = { page: 0, truncated: false };
  const reviews = await octokit.paginate(
    octokit.rest.pulls.listReviews,
    { owner, repo, pull_number: prNumber, per_page: COMMENTS_PAGE_SIZE },
    (response, done) =>
      stopPaginatedPage(
        reviewPage,
        response.data,
        COMMENTS_PAGE_SIZE,
        COMMENT_PAGINATION_MAX_PAGES,
        done,
      ),
  );
  return ((pinnedReturn: readonly PrReview[] | Promise<readonly PrReview[]>) => pinnedReturn)(
    reviews.map((review) => ({
      id: review.id,
      userId: review.user?.id ?? null,
      authorLogin: review.user?.login ?? null,
      body: review.body ?? null,
      commitId: review.commit_id ?? null,
      htmlUrl: review.html_url,
      state: prReviewState(review.state),
    })),
  );
}

const REVIEW_CHECK_RUN_NAME = "PR Agent Review";

const LIFECYCLE_REACTIONS = new Set<string>([
  GITHUB_REACTION_EYES,
  GITHUB_REACTION_PLUS_ONE,
  GITHUB_REACTION_MINUS_ONE,
]);

type ListedReaction = {
  readonly id: number;
  readonly content: string;
  readonly user: { readonly id: number } | null;
};

function reactionEndpoints(
  octokit: ReturnType<typeof installationOctokit>,
  owner: string,
  repo: string,
  target: AcknowledgementTarget,
) {
  if (target.kind === "pr") {
    return {
      create: (content: GithubReactionContent) =>
        octokit.rest.reactions.createForIssue({
          owner,
          repo,
          issue_number: target.prNumber,
          content,
        }),
      list: () =>
        octokit.paginate(octokit.rest.reactions.listForIssue, {
          owner,
          repo,
          issue_number: target.prNumber,
          per_page: 100,
        }),
      delete: (reactionId: number) =>
        octokit.rest.reactions.deleteForIssue({
          owner,
          repo,
          issue_number: target.prNumber,
          reaction_id: reactionId,
        }),
    };
  }
  if (target.kind === "issueComment") {
    return {
      create: (content: GithubReactionContent) =>
        octokit.rest.reactions.createForIssueComment({
          owner,
          repo,
          comment_id: target.commentId,
          content,
        }),
      list: () =>
        octokit.paginate(octokit.rest.reactions.listForIssueComment, {
          owner,
          repo,
          comment_id: target.commentId,
          per_page: 100,
        }),
      delete: (reactionId: number) =>
        octokit.rest.reactions.deleteForIssueComment({
          owner,
          repo,
          comment_id: target.commentId,
          reaction_id: reactionId,
        }),
    };
  }
  return {
    create: (content: GithubReactionContent) =>
      octokit.rest.reactions.createForPullRequestReviewComment({
        owner,
        repo,
        comment_id: target.commentId,
        content,
      }),
    list: () =>
      octokit.paginate(octokit.rest.reactions.listForPullRequestReviewComment, {
        owner,
        repo,
        comment_id: target.commentId,
        per_page: 100,
      }),
    delete: (reactionId: number) =>
      octokit.rest.reactions.deleteForPullRequestComment({
        owner,
        repo,
        comment_id: target.commentId,
        reaction_id: reactionId,
      }),
  };
}

async function safeReaction(
  token: string,
  owner: string,
  repo: string,
  target: AcknowledgementTarget,
  content: GithubReactionContent = GITHUB_REACTION_EYES,
  expiresAtTs?: number,
) {
  const octokit = installationOctokit(token, expiresAtTs);
  await reactionEndpoints(octokit, owner, repo, target).create(content);
}

async function listLifecycleReactions(
  token: string,
  owner: string,
  repo: string,
  target: AcknowledgementTarget,
  expiresAtTs?: number,
) {
  const octokit = installationOctokit(token, expiresAtTs);
  return ((pinnedReturn: readonly ListedReaction[] | Promise<readonly ListedReaction[]>) =>
    pinnedReturn)(reactionEndpoints(octokit, owner, repo, target).list());
}

async function deleteReaction(
  token: string,
  owner: string,
  repo: string,
  target: AcknowledgementTarget,
  reactionId: number,
  expiresAtTs?: number,
) {
  const octokit = installationOctokit(token, expiresAtTs);
  await reactionEndpoints(octokit, owner, repo, target).delete(reactionId);
}

async function setLifecycleReaction(
  token: string,
  owner: string,
  repo: string,
  target: AcknowledgementTarget,
  content: GithubReactionContent,
  botUserId: number | undefined,
  expiresAtTs?: number,
) {
  if (botUserId == null) {
    await safeReaction(token, owner, repo, target, content, expiresAtTs);
    return;
  }

  const existing = await listLifecycleReactions(token, owner, repo, target, expiresAtTs);
  const mine = existing.filter(
    (reaction) => reaction.user?.id === botUserId && LIFECYCLE_REACTIONS.has(reaction.content),
  );
  const hasDesired = mine.some((reaction) => reaction.content === content);
  await Promise.all(
    mine
      .filter((reaction) => reaction.content !== content)
      .map((reaction) => deleteReaction(token, owner, repo, target, reaction.id, expiresAtTs)),
  );
  if (!hasDesired) {
    await safeReaction(token, owner, repo, target, content, expiresAtTs);
  }
}

async function reactOnAckTargets(
  token: string,
  owner: string,
  repo: string,
  targets: readonly AcknowledgementTarget[],
  content: GithubReactionContent,
  botUserId: number | undefined,
  expiresAtTs?: number,
  strict = false,
) {
  await Promise.all(
    targets.map(async (target) => {
      try {
        await setLifecycleReaction(token, owner, repo, target, content, botUserId, expiresAtTs);
      } catch (e) {
        const status = httpStatus(e);
        if (status === 422) return;
        if (strict && isConfirmedCapabilityDenial(e)) throw e;
        if (status === 403) {
          logDebug("reaction_suppressed_forbidden", {
            owner,
            repo,
            target,
            reaction: content,
            status,
          });
          return;
        }
        logDebug("ack_reaction_failed", {
          owner,
          repo,
          targetKind: target.kind,
          reaction: content,
          message: errorMessage(e),
        });
      }
    }),
  );
}

async function postSlashReply(
  token: string,
  owner: string,
  repo: string,
  target: ReplyTarget,
  body: string,
  expiresAtTs?: number,
) {
  const octokit = installationOctokit(token, expiresAtTs);
  if (target.kind === "inlineReviewThread") {
    const { data } = await octokit.rest.pulls.createReplyForReviewComment({
      owner,
      repo,
      pull_number: target.prNumber,
      comment_id: target.inReplyToCommentId,
      body,
    });
    return ((pinnedReturn: { commentId: number } | Promise<{ commentId: number }>) => pinnedReturn)(
      { commentId: data.id },
    );
  }
  const { data } = await octokit.rest.issues.createComment({
    owner,
    repo,
    issue_number: target.prNumber,
    body,
    ...(firstOperationIntentMarker(body) === undefined ? {} : { request: { retries: 0 } }),
  });
  return ((pinnedReturn: { commentId: number } | Promise<{ commentId: number }>) => pinnedReturn)({
    commentId: data.id,
  });
}

async function getPullRequestHead(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  expiresAtTs?: number,
) {
  const octokit = installationOctokit(token, expiresAtTs);
  const { data } = await octokit.rest.pulls.get({
    owner,
    repo,
    pull_number: prNumber,
  });
  return ((
    pinnedReturn:
      | { headSha: string; pullRequest: PullRequestForFileList }
      | Promise<{ headSha: string; pullRequest: PullRequestForFileList }>,
  ) => pinnedReturn)({ headSha: data.head.sha, pullRequest: data });
}

async function createGithubCheckRunOrRecoverDuplicate(
  token: string,
  owner: string,
  repo: string,
  headSha: string,
  externalId: string,
  summary: string,
  expiresAtTs: number,
) {
  try {
    return ((
      pinnedReturn:
        | { id: number; url: string | null }
        | Promise<{ id: number; url: string | null }>,
    ) => pinnedReturn)(
      await createReviewCheckRun(
        token,
        owner,
        repo,
        {
          name: REVIEW_CHECK_RUN_NAME,
          headSha,
          externalId,
          summary,
        },
        expiresAtTs,
      ),
    );
  } catch (createError) {
    if (!isDuplicateCheckRunCreationError(createError)) throw createError;
    const duplicate = await findReviewCheckRunByName(
      token,
      owner,
      repo,
      headSha,
      REVIEW_CHECK_RUN_NAME,
      externalId,
      expiresAtTs,
    );
    if (duplicate == null) throw createError;
    return ((
      pinnedReturn:
        | { id: number; url: string | null }
        | Promise<{ id: number; url: string | null }>,
    ) => pinnedReturn)(duplicate);
  }
}

export function createPrSurfaceImpl(params: CreatePrSurfaceParams) {
  const { cfg, installationId, owner, repo, prNumber } = params;
  let installation: InstallationToken | undefined = params.installation;
  let botUserId: number | undefined;
  let botIdentityLoaded = false;

  async function ensureAuth() {
    if (params.tokenResolver) {
      installation = await params.tokenResolver();
      return ((
        pinnedReturn:
          | { token: string; expiresAtTs: number }
          | Promise<{ token: string; expiresAtTs: number }>,
      ) => pinnedReturn)({ token: installation.token, expiresAtTs: installation.expiresAtTs });
    }
    if (installation != null && !isInstallationTokenNearExpiry(installation.expiresAtTs)) {
      return ((
        pinnedReturn:
          | { token: string; expiresAtTs: number }
          | Promise<{ token: string; expiresAtTs: number }>,
      ) => pinnedReturn)({ token: installation.token, expiresAtTs: installation.expiresAtTs });
    }
    const fresh = await mintInstallationToken(cfg, installationId);
    installation = fresh;
    return ((
      pinnedReturn:
        | { token: string; expiresAtTs: number }
        | Promise<{ token: string; expiresAtTs: number }>,
    ) => pinnedReturn)({ token: fresh.token, expiresAtTs: fresh.expiresAtTs });
  }

  async function ensureBotUserId() {
    if (botIdentityLoaded)
      return ((pinnedReturn: (number | undefined) | Promise<number | undefined>) => pinnedReturn)(
        botUserId,
      );
    try {
      const bot = await getAppBotIdentity(cfg);
      botUserId = bot.userId;
      botIdentityLoaded = true;
    } catch (error) {
      logWarn("pr_surface_bot_identity_failed", {
        installationId,
        owner,
        repo,
        message: sanitizeLogMessage(errorMessage(error)),
      });
      botUserId = undefined;
    }
    return ((pinnedReturn: (number | undefined) | Promise<number | undefined>) => pinnedReturn)(
      botUserId,
    );
  }

  const surface = {
    owner,
    repo,
    prNumber,
    capabilities: params.capabilities,

    async getHead() {
      const { token, expiresAtTs } = await ensureAuth();
      return getPullRequestHead(token, owner, repo, prNumber, expiresAtTs);
    },

    async getHeadSha() {
      return (await this.getHead()).headSha;
    },

    async getBotLogin() {
      return (await getAppBotIdentity(cfg)).login;
    },

    async setAcknowledgementReaction(targets, kind) {
      const { token, expiresAtTs } = await ensureAuth();
      const botId = await ensureBotUserId();
      await reactOnAckTargets(
        token,
        owner,
        repo,
        targets,
        kind,
        botId,
        expiresAtTs,
        params.capabilities != null,
      );
    },

    async replyAt(target, body) {
      const { token, expiresAtTs } = await ensureAuth();
      return postSlashReply(token, owner, repo, target, body, expiresAtTs);
    },

    async findProgressComment(sentinel) {
      const { token, expiresAtTs } = await ensureAuth();
      const found = await findIssueCommentBySentinel(
        token,
        owner,
        repo,
        prNumber,
        sentinel,
        expiresAtTs,
      );
      return found ? { id: found.id, url: found.url, body: found.body } : null;
    },

    async resolveProgressComment(sentinel, hintCommentId) {
      const { token, expiresAtTs } = await ensureAuth();
      const resolved = await resolveVerifiedSummaryCommentRef(
        token,
        owner,
        repo,
        prNumber,
        sentinel,
        hintCommentId,
        expiresAtTs,
      );
      if (!resolved) return null;
      const { source: _source, ...ref } = resolved;
      return ref;
    },

    async upsertProgressComment(body, sentinel, knownExisting) {
      const { token, expiresAtTs } = await ensureAuth();
      const mappedKnown =
        knownExisting == null ? knownExisting : { id: knownExisting.id, url: knownExisting.url };
      return upsertReviewSummaryComment(
        token,
        owner,
        repo,
        prNumber,
        body,
        sentinel,
        mappedKnown,
        expiresAtTs,
      );
    },

    async editComment(commentId, body) {
      const { token, expiresAtTs } = await ensureAuth();
      await updateIssueComment(token, owner, repo, commentId, body, expiresAtTs);
    },

    async listReviewComments() {
      const { token, expiresAtTs } = await ensureAuth();
      return listReviewCommentsForPr(token, owner, repo, prNumber, expiresAtTs);
    },

    async listPullRequestReviews() {
      const { token, expiresAtTs } = await ensureAuth();
      return listPullRequestReviewsForPr(token, owner, repo, prNumber, expiresAtTs);
    },

    async setReviewCommitStatus(headSha, status) {
      const { token, expiresAtTs } = await ensureAuth();
      await setReviewCommitStatus(token, owner, repo, headSha, status, expiresAtTs);
    },

    async publishThreadBatch(review: ThreadBatchReview) {
      const { token, expiresAtTs } = await ensureAuth();
      const result = await createPullRequestReviewWithComments(
        token,
        owner,
        repo,
        prNumber,
        {
          body: review.body,
          event: review.event,
          comments: review.comments ? [...review.comments] : undefined,
          commitId: review.commitId,
        },
        expiresAtTs,
      );
      return { reviewId: result.id, reviewUrl: result.url };
    },

    async dismissPullRequestReview(review) {
      const { token, expiresAtTs } = await ensureAuth();
      await dismissGithubPullRequestReview(token, owner, repo, prNumber, review, expiresAtTs);
    },

    async listInlineReviewThreads() {
      const { token, expiresAtTs } = await ensureAuth();
      return listReviewThreadResolution(token, owner, repo, prNumber, expiresAtTs);
    },

    async getReviewThread(threadNodeId) {
      const { token, expiresAtTs } = await ensureAuth();
      return getReviewThreadSnapshot(token, threadNodeId, expiresAtTs);
    },

    async resolveInlineReviewThread(threadId) {
      const { token, expiresAtTs } = await ensureAuth();
      await resolveReviewThread(token, threadId, expiresAtTs);
    },

    async listChangedFiles(caps, pullRequest) {
      const { token, expiresAtTs } = await ensureAuth();
      return fetchPullRequestFiles(token, owner, repo, prNumber, caps, pullRequest, expiresAtTs);
    },

    async listCommitCompareFiles(base, head) {
      const { token, expiresAtTs } = await ensureAuth();
      return listCommitCompareFiles({
        token,
        tokenExpiresAtTs: expiresAtTs,
        owner,
        repo,
        base,
        head,
      });
    },

    async getLabels() {
      const { token, expiresAtTs } = await ensureAuth();
      return listPullRequestLabels(token, owner, repo, prNumber, expiresAtTs);
    },

    async setLabels(labels) {
      const { token, expiresAtTs } = await ensureAuth();
      await setPullRequestLabels(token, owner, repo, prNumber, [...labels], expiresAtTs);
    },

    async startReviewCheck(headSha, externalId, summary = "PR Agent review is in progress.") {
      const { token, expiresAtTs } = await ensureAuth();
      return createGithubCheckRunOrRecoverDuplicate(
        token,
        owner,
        repo,
        headSha,
        externalId,
        summary,
        expiresAtTs,
      );
    },

    async findReviewCheck(headSha, externalId) {
      const { token, expiresAtTs } = await ensureAuth();
      return findReviewCheckRunByName(
        token,
        owner,
        repo,
        headSha,
        REVIEW_CHECK_RUN_NAME,
        externalId,
        expiresAtTs,
      );
    },

    async finishReviewCheck(outcome: ReviewCheckOutcome) {
      const { token, expiresAtTs } = await ensureAuth();
      const name = outcome.name ?? REVIEW_CHECK_RUN_NAME;
      await updateReviewCheckRun(
        token,
        owner,
        repo,
        outcome.checkRunId,
        {
          name,
          conclusion: outcome.conclusion,
          completedAt: new Date().toISOString(),
          summary: outcome.summary,
          detailsUrl: outcome.detailsUrl,
        },
        expiresAtTs,
      );
    },

    async getCiStatus(headSha) {
      const { token, expiresAtTs } = await ensureAuth();
      return readCiStatusSources({
        token,
        owner,
        repo,
        headSha,
        expiresAtTs,
        capabilityPolicy: params.capabilities,
      });
    },

    async getReviewCommitStatuses(headSha) {
      const { token, expiresAtTs } = await ensureAuth();
      const result = await listLegacyCommitStatusesForHeadDetailed(
        token,
        owner,
        repo,
        headSha,
        expiresAtTs,
      );
      if (result.truncated) {
        throw new AppError({
          domain: "github",
          kind: "preflight_unavailable",
          message: "GitHub commit-status evidence is incomplete",
        });
      }
      return result.legacyStatuses;
    },

    async listPullsForHead(headSha) {
      const { token, expiresAtTs } = await ensureAuth();
      return listPullsForHead(token, owner, repo, headSha, expiresAtTs);
    },

    async listFailingActionsJobs(headSha) {
      const { token, expiresAtTs } = await ensureAuth();
      const result = await listFailingActionsJobsForHead(token, owner, repo, headSha, expiresAtTs);
      if (!result.ok) await params.capabilities?.deny("actionsRead");
      return result;
    },

    async downloadActionsJobLogs(jobId) {
      const { token, expiresAtTs } = await ensureAuth();
      const result = await downloadActionsJobLogs(token, owner, repo, jobId, expiresAtTs);
      if (!result.ok && result.reason === "actions_permission")
        await params.capabilities?.deny("actionsRead");
      return result;
    },

    async gitCredentialAuth() {
      return ensureAuth();
    },

    async listConversationComments() {
      const { token, expiresAtTs } = await ensureAuth();
      return listConversationCommentsForPr(token, owner, repo, prNumber, expiresAtTs);
    },

    async editReviewComment(commentId, body) {
      const { token, expiresAtTs } = await ensureAuth();
      const octokit = installationOctokit(token, expiresAtTs);
      try {
        await octokit.rest.pulls.updateReviewComment({
          owner,
          repo,
          comment_id: commentId,
          body,
        });
        return true;
      } catch (error) {
        if (httpStatus(error) === 404) return false;
        throw error;
      }
    },

    async updatePullRequest(update) {
      const { token, expiresAtTs } = await ensureAuth();
      const octokit = installationOctokit(token, expiresAtTs);
      await octokit.rest.pulls.update({
        owner,
        repo,
        pull_number: prNumber,
        title: update.title,
        body: update.body,
      });
      return { prNumber };
    },

    async listPushedCommits() {
      const { token, expiresAtTs } = await ensureAuth();
      return listPushedCommitsForPr(token, owner, repo, prNumber, expiresAtTs);
    },

    async lookupGitHubUser(userId) {
      const { token, expiresAtTs } = await ensureAuth();
      const octokit = installationOctokit(token, expiresAtTs);
      try {
        const { data } = await octokit.rest.users.getById({ account_id: userId });
        return {
          id: data.id,
          login: data.login ?? "unknown",
          name: data.name ?? null,
          email: data.email ?? null,
          type: data.type ?? "User",
        };
      } catch {
        return null;
      }
    },
  } satisfies PrSurface;
  const policy = params.capabilities;
  if (!policy) return ((pinnedReturn: PrSurface) => pinnedReturn)(surface);
  function guard<Args extends unknown[], Result>(
    operation: InstallationOperation,
    original: (...args: Args) => Promise<Result>,
  ) {
    return ((pinnedReturn: (...args: Args) => Promise<Result>) => pinnedReturn)(async (...args) => {
      if (policy?.access(operation) === "denied") {
        throw new AppError({
          domain: "github",
          kind: "essential_access_denied",
          message: "GitHub installation operation is unavailable",
          context: { operation },
        });
      }
      try {
        return await original(...args);
      } catch (error) {
        if (!isConfirmedCapabilityDenial(error)) throw error;
        await policy?.deny(operation);
        throw new AppError({
          domain: "github",
          kind: "essential_access_denied",
          message: "GitHub denied installation operation",
          context: { operation },
          cause: error,
        });
      }
    });
  }
  return ((pinnedReturn: PrSurface) => pinnedReturn)({
    ...surface,
    getHead: guard("pullRequestsRead", surface.getHead.bind(surface)),
    getHeadSha: guard("pullRequestsRead", surface.getHeadSha.bind(surface)),
    getReviewCommitStatuses: guard("statusesRead", surface.getReviewCommitStatuses.bind(surface)),
    setAcknowledgementReaction: guard(
      "reactionsWrite",
      surface.setAcknowledgementReaction.bind(surface),
    ),
    replyAt: guard("commentsWrite", surface.replyAt.bind(surface)),
    findProgressComment: guard("pullRequestsRead", surface.findProgressComment.bind(surface)),
    resolveProgressComment: guard("pullRequestsRead", surface.resolveProgressComment.bind(surface)),
    upsertProgressComment: guard("commentsWrite", surface.upsertProgressComment.bind(surface)),
    editComment: guard("commentsWrite", surface.editComment.bind(surface)),
    listReviewComments: guard("pullRequestsRead", surface.listReviewComments.bind(surface)),
    listPullRequestReviews: guard("pullRequestsRead", surface.listPullRequestReviews.bind(surface)),
    setReviewCommitStatus: guard("statusesWrite", surface.setReviewCommitStatus.bind(surface)),
    publishThreadBatch: guard("reviewWrite", surface.publishThreadBatch.bind(surface)),
    dismissPullRequestReview: guard("reviewWrite", surface.dismissPullRequestReview.bind(surface)),
    listInlineReviewThreads: guard(
      "pullRequestsRead",
      surface.listInlineReviewThreads.bind(surface),
    ),
    getReviewThread: guard("pullRequestsRead", surface.getReviewThread.bind(surface)),
    resolveInlineReviewThread: guard(
      "reviewWrite",
      surface.resolveInlineReviewThread.bind(surface),
    ),
    listChangedFiles: guard("pullRequestsRead", surface.listChangedFiles.bind(surface)),
    listCommitCompareFiles: guard("contentsRead", surface.listCommitCompareFiles.bind(surface)),
    getLabels: guard("labelsRead", surface.getLabels.bind(surface)),
    setLabels: guard("labelsWrite", surface.setLabels.bind(surface)),
    startReviewCheck: guard("checksWrite", surface.startReviewCheck.bind(surface)),
    findReviewCheck: guard("checksRead", surface.findReviewCheck.bind(surface)),
    finishReviewCheck: guard("checksWrite", surface.finishReviewCheck.bind(surface)),
    listPullsForHead: guard("pullRequestsRead", surface.listPullsForHead.bind(surface)),
    listFailingActionsJobs: guard("actionsRead", surface.listFailingActionsJobs.bind(surface)),
    downloadActionsJobLogs: guard("actionsRead", surface.downloadActionsJobLogs.bind(surface)),
    gitCredentialAuth: guard("contentsRead", surface.gitCredentialAuth.bind(surface)),
    listConversationComments: guard(
      "pullRequestsRead",
      surface.listConversationComments.bind(surface),
    ),
    editReviewComment: guard("reviewWrite", surface.editReviewComment.bind(surface)),
    updatePullRequest: guard("reviewWrite", surface.updatePullRequest.bind(surface)),
    listPushedCommits: guard("pullRequestsRead", surface.listPushedCommits.bind(surface)),
  });
}
