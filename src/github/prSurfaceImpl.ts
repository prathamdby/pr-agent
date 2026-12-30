import { getAppBotIdentity, installationOctokit } from "./appAuth.ts";
import { egressGateway } from "../security/egressGateway.ts";
import { logDebug, logWarn } from "../evlog.ts";
import {
  mintInstallationToken,
  isInstallationTokenNearExpiry,
  type InstallationToken,
} from "./installationToken.ts";
import { downloadActionsJobLogs, listFailingActionsJobsForHead } from "./ciStatus.ts";
import { listCommitCompareFiles } from "./ciStatus.ts";
import {
  readCiStatusSources,
  listPullsForHead,
  listLegacyCommitStatusesForHeadDetailed,
} from "./ciStatus.ts";
import { fetchPullRequestFiles, type PullRequestForFileList } from "./listPullRequestFiles.ts";
import {
  classifyGithubError,
  githubErrorMessage,
  httpStatus,
  isDuplicateCheckRunCreationError,
} from "./githubErrors.ts";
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
  unresolveReviewThread,
} from "./reviewThreadResolution.ts";
import { stopPaginatedPage } from "./appAuth.ts";
import { sanitizeLogMessage } from "../security/redact.ts";
import { isRecord } from "../util/typeGuards.ts";
import { splitDescriptionAgentBlock } from "../agent/description/descriptionRender.ts";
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
} from "./prSurface.ts";
import { prReviewState } from "./prSurface.ts";
import { firstOperationIntentMarker } from "./prSurfaceMutation.ts";
import { errorMessage } from "../errors/appError.ts";
import { AppError } from "../errors/appError.ts";
import {
  isConfirmedCapabilityDenial,
  minimalInstallationPermissions,
  SURFACE_SCOPED_PERMISSIONS,
  type InstallationOperation,
} from "./installationCapabilities.ts";
import { withScopedToken } from "./tokenBroker.ts";

const THREAD_OWNERSHIP_QUERY = `
query($threadId: ID!) {
  node(id: $threadId) {
    ... on PullRequestReviewThread {
      id
      pullRequest {
        number
        repository {
          name
          owner { login }
          nameWithOwner
        }
      }
    }
  }
}
`;

function surfaceBindingError(message: string, context?: Record<string, unknown>): AppError {
  return new AppError({
    domain: "github",
    kind: "essential_access_denied",
    message,
    ...(context != null ? { context } : {}),
  });
}

function surfaceHeadBindingError(
  owner: string,
  repo: string,
  prNumber: number,
  expectedHeadSha: string,
  actualHeadSha: string,
): AppError {
  return new AppError({
    domain: "github",
    kind: "head_sha_mismatch",
    message: "Mutation head SHA does not match the bound pull request head",
    context: { owner, repo, prNumber, expectedHeadSha, actualHeadSha },
  });
}

function trustedHtmlHref(href: string): boolean {
  if (href.length === 0) return false;
  for (let index = 0; index < href.length; index += 1) {
    const code = href.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  try {
    const parsed = new URL(href);
    return parsed.protocol === "https:" && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}

function urlMatchesRepositoryNumber(
  value: unknown,
  owner: string,
  repo: string,
  kind: "issues" | "pulls",
  number: number,
): boolean {
  if (typeof value !== "string") return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  const segments = parsed.pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length < 5) return false;
  return (
    segments[0] === "repos" &&
    segments[1]?.toLowerCase() === owner.toLowerCase() &&
    segments[2]?.toLowerCase() === repo.toLowerCase() &&
    segments[3] === kind &&
    Number(segments[4]) === number
  );
}

function claimsRepositoryPull(
  ownerLogin: string | undefined,
  repoName: string | undefined,
  nameWithOwner: string | undefined,
  owner: string,
  repo: string,
): boolean {
  if (
    ownerLogin != null &&
    repoName != null &&
    ownerLogin.toLowerCase() === owner.toLowerCase() &&
    repoName.toLowerCase() === repo.toLowerCase()
  ) {
    return true;
  }
  return nameWithOwner != null && nameWithOwner.toLowerCase() === `${owner}/${repo}`.toLowerCase();
}

async function listConversationCommentsForPr(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  expiresAtTs?: number,
): Promise<ListConversationCommentsResult> {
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
  return {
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
  };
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

type ListedReviewCommentUser = {
  readonly id?: number | null;
  readonly login?: string | null;
  readonly type?: string | null;
};

async function listReviewCommentsForPr(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  expiresAtTs?: number,
): Promise<ListReviewCommentsResult> {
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
  return {
    comments: rows.map(
      (
        comment: Omit<(typeof rows)[number], "user"> & {
          readonly user: ListedReviewCommentUser | null;
        },
      ) => ({
        id: comment.id,
        inReplyToId: comment.in_reply_to_id ?? null,
        pullRequestReviewId: comment.pull_request_review_id ?? null,
        userId: comment.user?.id ?? null,
        authorLogin: comment.user?.login ?? "unknown",
        authorAssociation: comment.author_association,
        ...(typeof comment.user?.type === "string" ? { authorType: comment.user.type } : {}),
        ...(typeof comment.created_at === "string" ? { createdAt: comment.created_at } : {}),
        ...(typeof comment.updated_at === "string" ? { updatedAt: comment.updated_at } : {}),
        body: comment.body,
        path: comment.path,
        line: comment.line ?? null,
        originalLine: comment.original_line ?? null,
        htmlUrl: comment.html_url,
      }),
    ),
    truncated: stoppedAtCap,
  };
}

async function listPullRequestReviewsForPr(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  expiresAtTs?: number,
): Promise<readonly PrReview[]> {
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
  return reviews.map((review) => ({
    id: review.id,
    userId: review.user?.id ?? null,
    authorLogin: review.user?.login ?? null,
    body: review.body,
    commitId: review.commit_id ?? null,
    htmlUrl: review.html_url,
    state: prReviewState(review.state),
  }));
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
): Promise<readonly ListedReaction[]> {
  const octokit = installationOctokit(token, expiresAtTs);
  return reactionEndpoints(octokit, owner, repo, target).list();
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
): Promise<{ commentId: number }> {
  const octokit = installationOctokit(token, expiresAtTs);
  if (target.kind === "inlineReviewThread") {
    const { data } = await octokit.rest.pulls.createReplyForReviewComment({
      owner,
      repo,
      pull_number: target.prNumber,
      comment_id: target.inReplyToCommentId,
      body,
      ...(firstOperationIntentMarker(body) === undefined ? {} : { request: { retries: 0 } }),
    });
    return { commentId: data.id };
  }
  const { data } = await octokit.rest.issues.createComment({
    owner,
    repo,
    issue_number: target.prNumber,
    body,
    ...(firstOperationIntentMarker(body) === undefined ? {} : { request: { retries: 0 } }),
  });
  return {
    commentId: data.id,
  };
}

async function getPullRequestHead(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  expiresAtTs?: number,
): Promise<{ headSha: string; pullRequest: PullRequestForFileList }> {
  const octokit = installationOctokit(token, expiresAtTs);
  const { data } = await octokit.rest.pulls.get({
    owner,
    repo,
    pull_number: prNumber,
  });
  return { headSha: data.head.sha, pullRequest: data };
}

async function createGithubCheckRunOrRecoverDuplicate(
  token: string,
  owner: string,
  repo: string,
  headSha: string,
  externalId: string,
  summary: string,
  expiresAtTs: number,
): Promise<{ id: number; url: string | null }> {
  try {
    return await createReviewCheckRun(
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
    return duplicate;
  }
}

export function createPrSurfaceImpl(params: CreatePrSurfaceParams): PrSurface {
  const { cfg, installationId, owner, repo, prNumber } = params;
  let installation: InstallationToken | undefined = params.installation;
  let botUserId: number | undefined;
  let botLogin: string | undefined;
  let botIdentityLoaded = false;

  function fallbackPermissions(): Readonly<Record<string, "read" | "write">> {
    return params.capabilities?.observation.permissions
      ? minimalInstallationPermissions(params.capabilities.observation.permissions)
      : { ...SURFACE_SCOPED_PERMISSIONS };
  }

  async function ensureAuth(): Promise<{ token: string; expiresAtTs: number }> {
    if (params.tokenResolver) {
      installation = await params.tokenResolver();
      return { token: installation.token, expiresAtTs: installation.expiresAtTs };
    }
    if (installation != null && !isInstallationTokenNearExpiry(installation.expiresAtTs)) {
      return { token: installation.token, expiresAtTs: installation.expiresAtTs };
    }
    const fresh = await mintInstallationToken(cfg, installationId, {
      repositories: [repo],
      permissions: fallbackPermissions(),
    });
    installation = fresh;
    return { token: fresh.token, expiresAtTs: fresh.expiresAtTs };
  }

  async function ensureBotUserId(): Promise<number | undefined> {
    if (botIdentityLoaded) return botUserId;
    try {
      const bot = await getAppBotIdentity(cfg);
      botUserId = bot.userId;
      botLogin = bot.login;
      botIdentityLoaded = true;
    } catch (error) {
      logWarn("pr_surface_bot_identity_failed", {
        installationId,
        owner,
        repo,
        message: sanitizeLogMessage(errorMessage(error)),
      });
      botUserId = undefined;
      botLogin = undefined;
    }
    return botUserId;
  }

  const egress = params.egress ?? egressGateway;
  const SERVER_MARKER_NAMES = [
    "objection-answer",
    "progress-revision",
    "verification-failure",
    "verification-stub",
    "finding-row",
    "operation-intent",
    "review-pointer",
    "ci-action",
    "ci-rollup",
    "ci-summary",
    "review-meta",
    "finding",
    "receipt",
  ] as const;
  const BOT_MARKER_RE = new RegExp(
    `(<!--\\s*(?:(?:\\/\\s*)?pr-agent:(?:${SERVER_MARKER_NAMES.join("|")})(?:\\s+[^\\n<>]*?)?|pr-agent-progress|PR_AGENT_DESCRIPTION_(?:BEGIN|END))\\s*-->)`,
    "g",
  );
  const TRUSTED_HTML_TAG_RE =
    /<(a) href="([^"<>]*)">|<\/(a)>|<(table|tbody|tr|td|strong|em|code|br|sub|details|summary)>|<\/(table|tbody|tr|td|strong|em|code|sub|details|summary)>/g;

  function sanitizeMarkdownSegment(segment: string, preserveTrustedHtml: boolean): string {
    if (!preserveTrustedHtml || !segment.includes("<")) {
      return egress.sanitizeText("github_markdown", segment);
    }
    const restores: string[] = [];
    let tokenPrefix = "PRAGENTTRUSTEDHTMLPLACEHOLDER";
    while (segment.includes(tokenPrefix)) tokenPrefix += "X";
    const protectedText = segment.replace(
      TRUSTED_HTML_TAG_RE,
      (match: string, _aOpen?: string, href?: string) => {
        if (match.startsWith("<a href=") && href != null && !trustedHtmlHref(href)) return match;
        const token = `${tokenPrefix}${restores.length}END`;
        restores.push(match);
        return token;
      },
    );
    if (restores.length === 0) return egress.sanitizeText("github_markdown", segment);
    const sanitized = egress.sanitizeText("github_markdown", protectedText);
    return restores.reduce(
      (text, tag, index) => text.replace(`${tokenPrefix}${index}END`, tag),
      sanitized,
    );
  }

  function egressText(
    surface: "github_markdown" | "github_title" | "ci_summary",
    text: string,
    preserveTrustedHtml = false,
  ): string {
    if (surface !== "github_markdown") return egress.sanitizeText(surface, text);
    const parts = text.split(BOT_MARKER_RE);
    if (parts.length === 1) return sanitizeMarkdownSegment(text, preserveTrustedHtml);
    return parts
      .map((part, index) =>
        index % 2 === 1 ? part : sanitizeMarkdownSegment(part, preserveTrustedHtml),
      )
      .join("");
  }

  function sanitizePullRequestBody(body: string): string {
    const split = splitDescriptionAgentBlock(body);
    if (split == null) return egress.sanitizeText("postgres_artifact", body);
    return (
      egress.sanitizeText("postgres_artifact", split.before) +
      egressText("github_markdown", split.agentBlock, true) +
      egress.sanitizeText("postgres_artifact", split.after)
    );
  }

  function threadScope() {
    return {
      installationId,
      repoId: params.repoId ?? 0,
      owner,
      repo,
      prNumber,
    };
  }

  async function verifyBotOwnership(
    user: unknown,
    label: string,
    context: Record<string, unknown>,
  ): Promise<void> {
    const expectedBotId = await ensureBotUserId();
    if (expectedBotId == null) return;
    const actualUserId = isRecord(user) && typeof user.id === "number" ? user.id : undefined;
    const actualLogin = isRecord(user) && typeof user.login === "string" ? user.login : undefined;
    if (
      actualUserId !== expectedBotId &&
      !(actualUserId == null && botLogin != null && actualLogin === botLogin)
    ) {
      throw surfaceBindingError(`${label} is not owned by the GitHub App bot`, {
        ...context,
        expectedBotUserId: expectedBotId,
        actualUserId: actualUserId ?? null,
      });
    }
  }

  async function verifyIssueCommentOwnership(
    commentId: number,
    token: string,
    expiresAtTs?: number,
    options: { readonly requireBot?: boolean; readonly allowMissing?: boolean } = {},
  ): Promise<boolean> {
    const requireBot = options.requireBot ?? true;
    const allowMissing = options.allowMissing ?? false;
    const octokit = installationOctokit(token, expiresAtTs);
    const getComment = octokit.rest.issues.getComment;
    if (typeof getComment === "function") {
      let raw: unknown;
      try {
        raw = (await getComment({ owner, repo, comment_id: commentId })).data;
      } catch (error) {
        if (httpStatus(error) === 404) {
          if (allowMissing) return false;
          throw surfaceBindingError("Issue comment does not exist for the bound pull request", {
            commentId,
          });
        }
        throw error;
      }
      if (!isRecord(raw)) {
        throw surfaceBindingError("GitHub returned malformed issue comment data", { commentId });
      }
      if (raw.id !== commentId) {
        throw surfaceBindingError("GitHub returned a different issue comment", { commentId });
      }
      if (!urlMatchesRepositoryNumber(raw.issue_url, owner, repo, "issues", prNumber)) {
        throw surfaceBindingError("Issue comment does not belong to the bound pull request", {
          commentId,
        });
      }
      if (requireBot) await verifyBotOwnership(raw.user, "Issue comment", { commentId });
      return true;
    }
    const listed = await listConversationCommentsForPr(token, owner, repo, prNumber, expiresAtTs);
    const comment = listed.comments.find((entry) => entry.id === commentId);
    if (comment == null) {
      if (allowMissing) return false;
      throw surfaceBindingError("Issue comment does not belong to the bound pull request", {
        commentId,
      });
    }
    const expectedBotId = requireBot ? await ensureBotUserId() : undefined;
    if (expectedBotId != null && (botLogin == null || comment.authorLogin !== botLogin)) {
      throw surfaceBindingError("Issue comment is not owned by the GitHub App bot", {
        commentId,
        expectedBotLogin: botLogin ?? null,
      });
    }
    return true;
  }

  async function verifyReviewCommentOwnership(
    commentId: number,
    token: string,
    expiresAtTs?: number,
    options: { readonly requireBot?: boolean; readonly allowMissing?: boolean } = {},
  ): Promise<boolean> {
    const requireBot = options.requireBot ?? true;
    const allowMissing = options.allowMissing ?? false;
    const octokit = installationOctokit(token, expiresAtTs);
    const getReviewComment = octokit.rest.pulls.getReviewComment;
    if (typeof getReviewComment === "function") {
      let raw: unknown;
      try {
        raw = (await getReviewComment({ owner, repo, comment_id: commentId })).data;
      } catch (error) {
        if (httpStatus(error) === 404) {
          if (allowMissing) return false;
          throw surfaceBindingError("Review comment does not exist for the bound pull request", {
            commentId,
          });
        }
        throw error;
      }
      if (!isRecord(raw)) {
        throw surfaceBindingError("GitHub returned malformed review comment data", { commentId });
      }
      if (raw.id !== commentId) {
        throw surfaceBindingError("GitHub returned a different review comment", { commentId });
      }
      const pullRequestUrl = Reflect.get(raw, "pull_request_url");
      if (
        typeof pullRequestUrl === "string" &&
        !urlMatchesRepositoryNumber(pullRequestUrl, owner, repo, "pulls", prNumber)
      ) {
        throw surfaceBindingError("Review comment does not belong to the bound pull request", {
          commentId,
        });
      }
      if (requireBot) await verifyBotOwnership(raw.user, "Review comment", { commentId });
      return true;
    }
    const listed = await listReviewCommentsForPr(token, owner, repo, prNumber, expiresAtTs);
    const comment = listed.comments.find((entry) => entry.id === commentId);
    if (comment == null) {
      if (allowMissing) return false;
      throw surfaceBindingError("Review comment does not belong to the bound pull request", {
        commentId,
      });
    }
    const expectedBotId = requireBot ? await ensureBotUserId() : undefined;
    if (expectedBotId != null) {
      if (comment.userId != null) {
        if (comment.userId !== expectedBotId) {
          throw surfaceBindingError("Review comment is not owned by the GitHub App bot", {
            commentId,
            expectedBotUserId: expectedBotId,
            actualUserId: comment.userId,
          });
        }
      } else if (botLogin == null || comment.authorLogin !== botLogin) {
        throw surfaceBindingError("Review comment is not owned by the GitHub App bot", {
          commentId,
          expectedBotLogin: botLogin ?? null,
        });
      }
    }
    return true;
  }

  async function verifyReviewOwnership(
    reviewId: number,
    token: string,
    expiresAtTs?: number,
  ): Promise<void> {
    const octokit = installationOctokit(token, expiresAtTs);
    const getReview = octokit.rest.pulls.getReview;
    if (typeof getReview === "function") {
      let raw: unknown;
      try {
        raw = (await getReview({ owner, repo, pull_number: prNumber, review_id: reviewId })).data;
      } catch (error) {
        if (httpStatus(error) === 404) {
          throw surfaceBindingError("Review does not exist for the bound pull request", {
            reviewId,
          });
        }
        throw error;
      }
      if (!isRecord(raw)) {
        throw surfaceBindingError("GitHub returned malformed pull request review data", {
          reviewId,
        });
      }
      if (raw.id !== reviewId) {
        throw surfaceBindingError("GitHub returned a different pull request review", {
          reviewId,
        });
      }
      const pullRequestUrl = Reflect.get(raw, "pull_request_url");
      if (
        typeof pullRequestUrl === "string" &&
        !urlMatchesRepositoryNumber(pullRequestUrl, owner, repo, "pulls", prNumber)
      ) {
        throw surfaceBindingError("Review does not belong to the bound pull request", {
          reviewId,
        });
      }
      return;
    }
    const reviews = await listPullRequestReviewsForPr(token, owner, repo, prNumber, expiresAtTs);
    if (!reviews.some((review) => review.id === reviewId)) {
      throw surfaceBindingError("Review does not belong to the bound pull request", {
        reviewId,
      });
    }
  }

  async function verifyHeadMatches(
    headSha: string,
    token: string,
    expiresAtTs?: number,
  ): Promise<void> {
    const head = await getPullRequestHead(token, owner, repo, prNumber, expiresAtTs);
    if (head.headSha !== headSha) {
      throw surfaceHeadBindingError(owner, repo, prNumber, head.headSha, headSha);
    }
  }

  async function verifyCommitBelongsToPr(
    headSha: string,
    token: string,
    expiresAtTs?: number,
  ): Promise<void> {
    const head = await getPullRequestHead(token, owner, repo, prNumber, expiresAtTs);
    if (head.headSha === headSha) return;
    const pulls = await listPullsForHead(token, owner, repo, headSha, expiresAtTs);
    if (pulls.some((pull) => pull.number === prNumber)) return;
    throw surfaceHeadBindingError(owner, repo, prNumber, head.headSha, headSha);
  }

  async function verifyCheckRunHead(
    checkRunId: number,
    token: string,
    expiresAtTs?: number,
    recordedHeadSha?: string,
  ): Promise<void> {
    const octokit = installationOctokit(token, expiresAtTs);
    const getCheckRun = octokit.rest.checks.get;
    if (typeof getCheckRun !== "function") {
      throw surfaceBindingError("Cannot verify review check-run ownership", { checkRunId });
    }
    let raw: unknown;
    try {
      raw = (await getCheckRun({ owner, repo, check_run_id: checkRunId })).data;
    } catch (error) {
      if (httpStatus(error) === 404) {
        throw surfaceBindingError("Check run does not exist for the bound pull request", {
          checkRunId,
        });
      }
      throw error;
    }
    if (!isRecord(raw) || typeof raw.head_sha !== "string") {
      throw surfaceBindingError("GitHub returned malformed check-run data", { checkRunId });
    }
    if (recordedHeadSha != null && raw.head_sha !== recordedHeadSha) {
      throw surfaceHeadBindingError(owner, repo, prNumber, recordedHeadSha, raw.head_sha);
    }
    const associated = Array.isArray(raw.pull_requests) ? raw.pull_requests : undefined;
    if (associated != null && associated.length > 0) {
      if (!associated.some((entry) => isRecord(entry) && entry.number === prNumber)) {
        throw surfaceBindingError("Check run belongs to a different pull request", { checkRunId });
      }
      return;
    }
    await verifyCommitBelongsToPr(raw.head_sha, token, expiresAtTs);
  }

  async function verifyThreadOwnership(
    threadId: string,
    token: string,
    expiresAtTs?: number,
  ): Promise<void> {
    const octokit = installationOctokit(token, expiresAtTs);
    const response: unknown = await octokit.graphql(THREAD_OWNERSHIP_QUERY, { threadId });
    const node =
      isRecord(response) && isRecord(response.node)
        ? response.node
        : isRecord(response) && isRecord(response.data) && isRecord(response.data.node)
          ? response.data.node
          : undefined;
    if (node == null || node.id !== threadId) {
      throw surfaceBindingError("Review thread does not belong to the bound pull request", {
        threadId,
      });
    }
    const pullRequest = isRecord(node.pullRequest) ? node.pullRequest : undefined;
    if (pullRequest == null || pullRequest.number !== prNumber) {
      throw surfaceBindingError("Review thread belongs to a different pull request", {
        threadId,
      });
    }
    const repository = isRecord(pullRequest.repository) ? pullRequest.repository : undefined;
    const repoOwner =
      repository != null && isRecord(repository.owner) && typeof repository.owner.login === "string"
        ? repository.owner.login
        : undefined;
    const repoName =
      repository != null && typeof repository.name === "string" ? repository.name : undefined;
    const nameWithOwner =
      repository != null && typeof repository.nameWithOwner === "string"
        ? repository.nameWithOwner
        : undefined;
    if (!claimsRepositoryPull(repoOwner, repoName, nameWithOwner, owner, repo)) {
      throw surfaceBindingError("Review thread belongs to a different repository", {
        threadId,
      });
    }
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
      for (const target of targets) {
        if (target.kind === "pr") {
          if (target.prNumber !== prNumber) {
            throw surfaceBindingError("Reaction target belongs to a different pull request", {
              targetPrNumber: target.prNumber,
            });
          }
        } else if (target.kind === "issueComment") {
          await verifyIssueCommentOwnership(target.commentId, token, expiresAtTs, {
            requireBot: false,
          });
        } else {
          await verifyReviewCommentOwnership(target.commentId, token, expiresAtTs, {
            requireBot: false,
          });
        }
      }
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
      if (target.prNumber !== prNumber) {
        throw surfaceBindingError("Reply target belongs to a different pull request", {
          targetPrNumber: target.prNumber,
        });
      }
      const { token, expiresAtTs } = await ensureAuth();
      return postSlashReply(
        token,
        owner,
        repo,
        target,
        egressText("github_markdown", body),
        expiresAtTs,
      );
    },

    async findProgressComment(sentinel) {
      const [{ token, expiresAtTs }, resolvedBotUserId] = await Promise.all([
        ensureAuth(),
        ensureBotUserId(),
      ]);
      const found = await findIssueCommentBySentinel(
        token,
        owner,
        repo,
        prNumber,
        sentinel,
        expiresAtTs,
        resolvedBotUserId,
      );
      return found ? { id: found.id, url: found.url, body: found.body } : null;
    },

    async resolveProgressComment(sentinel, hintCommentId) {
      const [{ token, expiresAtTs }, resolvedBotUserId] = await Promise.all([
        ensureAuth(),
        ensureBotUserId(),
      ]);
      const resolved = await resolveVerifiedSummaryCommentRef(
        token,
        owner,
        repo,
        prNumber,
        sentinel,
        hintCommentId,
        expiresAtTs,
        resolvedBotUserId,
      );
      if (!resolved) return null;
      const { source: _source, ...ref } = resolved;
      return ref;
    },

    async upsertProgressComment(body, sentinel, knownExisting) {
      const [{ token, expiresAtTs }, resolvedBotUserId] = await Promise.all([
        ensureAuth(),
        ensureBotUserId(),
      ]);
      if (knownExisting != null) {
        await verifyIssueCommentOwnership(knownExisting.id, token, expiresAtTs);
      }
      const mappedKnown =
        knownExisting == null ? knownExisting : { id: knownExisting.id, url: knownExisting.url };
      return upsertReviewSummaryComment(
        token,
        owner,
        repo,
        prNumber,
        egressText("github_markdown", body, true),
        sentinel,
        mappedKnown,
        expiresAtTs,
        resolvedBotUserId,
      );
    },

    async editComment(commentId, body) {
      const { token, expiresAtTs } = await ensureAuth();
      await verifyIssueCommentOwnership(commentId, token, expiresAtTs);
      await updateIssueComment(
        token,
        owner,
        repo,
        commentId,
        egressText("github_markdown", body, true),
        expiresAtTs,
      );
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
      await verifyCommitBelongsToPr(headSha, token, expiresAtTs);
      await setReviewCommitStatus(
        token,
        owner,
        repo,
        headSha,
        {
          ...status,
          description: egressText("ci_summary", status.description),
        },
        expiresAtTs,
      );
    },

    async publishThreadBatch(review: ThreadBatchReview) {
      const { token, expiresAtTs } = await ensureAuth();
      const result = await createPullRequestReviewWithComments(
        token,
        owner,
        repo,
        prNumber,
        {
          body: egressText("github_markdown", review.body, true),
          event: review.event,
          comments: review.comments
            ? review.comments.map((comment) => ({
                ...comment,
                body: egressText("github_markdown", comment.body, true),
              }))
            : undefined,
          commitId: review.commitId,
        },
        expiresAtTs,
      );
      return { reviewId: result.id, reviewUrl: result.url };
    },

    async dismissPullRequestReview(review) {
      const { token, expiresAtTs } = await ensureAuth();
      await verifyReviewOwnership(review.reviewId, token, expiresAtTs);
      await dismissGithubPullRequestReview(
        token,
        owner,
        repo,
        prNumber,
        { ...review, message: egressText("github_markdown", review.message) },
        expiresAtTs,
      );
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
      if (params.capabilities?.access("contentsWrite") !== "available") {
        throw new AppError({
          domain: "github",
          kind: "review_thread_resolution_denied",
          message: "GitHub installation cannot resolve review threads",
          context: { operation: "contentsWrite" },
        });
      }
      if (params.tokenBroker) {
        await withScopedToken(
          params.tokenBroker,
          { scope: threadScope(), role: "resolve_thread" },
          async (scoped) => {
            const expiresAtTs = Date.parse(scoped.expiresAt);
            await verifyThreadOwnership(
              threadId,
              scoped.token,
              Number.isFinite(expiresAtTs) ? expiresAtTs : undefined,
            );
            await resolveReviewThread(
              scoped.token,
              threadId,
              Number.isFinite(expiresAtTs) ? expiresAtTs : undefined,
            );
          },
        );
        return;
      }
      const { token, expiresAtTs } = await ensureAuth();
      await verifyThreadOwnership(threadId, token, expiresAtTs);
      await resolveReviewThread(token, threadId, expiresAtTs);
    },

    async unresolveInlineReviewThread(threadId) {
      if (params.capabilities?.access("contentsWrite") !== "available") {
        throw new AppError({
          domain: "github",
          kind: "review_thread_resolution_denied",
          message: "GitHub installation cannot resolve review threads",
          context: { operation: "contentsWrite" },
        });
      }
      if (params.tokenBroker) {
        await withScopedToken(
          params.tokenBroker,
          { scope: threadScope(), role: "resolve_thread" },
          async (scoped) => {
            const expiresAtTs = Date.parse(scoped.expiresAt);
            await verifyThreadOwnership(
              threadId,
              scoped.token,
              Number.isFinite(expiresAtTs) ? expiresAtTs : undefined,
            );
            await unresolveReviewThread(
              scoped.token,
              threadId,
              Number.isFinite(expiresAtTs) ? expiresAtTs : undefined,
            );
          },
        );
        return;
      }
      const { token, expiresAtTs } = await ensureAuth();
      await verifyThreadOwnership(threadId, token, expiresAtTs);
      await unresolveReviewThread(token, threadId, expiresAtTs);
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
      await verifyHeadMatches(headSha, token, expiresAtTs);
      return createGithubCheckRunOrRecoverDuplicate(
        token,
        owner,
        repo,
        headSha,
        externalId,
        egressText("ci_summary", summary),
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
      const recordedHeadSha = (outcome as ReviewCheckOutcome & { readonly headSha?: unknown })
        .headSha;
      await verifyCheckRunHead(
        outcome.checkRunId,
        token,
        expiresAtTs,
        typeof recordedHeadSha === "string" ? recordedHeadSha : undefined,
      );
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
          summary: egressText("ci_summary", outcome.summary),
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
      const exists = await verifyReviewCommentOwnership(commentId, token, expiresAtTs, {
        allowMissing: true,
      });
      if (!exists) return false;
      const octokit = installationOctokit(token, expiresAtTs);
      try {
        await octokit.rest.pulls.updateReviewComment({
          owner,
          repo,
          comment_id: commentId,
          body: egressText("github_markdown", body),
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
        title: egress.sanitizeText("postgres_artifact", update.title),
        body: sanitizePullRequestBody(update.body),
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
          login: data.login,
          name: data.name ?? null,
          email: data.email ?? null,
          type: data.type,
        };
      } catch (error) {
        const status = httpStatus(error);
        const errorKind = classifyGithubError(error);
        const meta = {
          owner,
          repo,
          prNumber,
          userId,
          errorKind,
          ...(status != null ? { httpStatus: status } : {}),
          message: sanitizeLogMessage(githubErrorMessage(error)),
        };
        if (errorKind === "not_found") logDebug("github_user_lookup_failed", meta);
        else logWarn("github_user_lookup_failed", meta);
        return null;
      }
    },
  } satisfies PrSurface;
  const policy = params.capabilities;
  function guard<Args extends unknown[], Result>(
    operation: InstallationOperation,
    original: (...args: Args) => Promise<Result>,
    mutation = false,
    denialKind:
      | "essential_access_denied"
      | "review_thread_resolution_denied" = "essential_access_denied",
  ): (...args: Args) => Promise<Result> {
    return async (...args) => {
      if (policy == null) {
        if (mutation) {
          throw new AppError({
            domain: "github",
            kind: denialKind,
            message: "GitHub capability policy is required for PR surface mutations",
            context: { operation },
          });
        }
      } else if (policy.access(operation) === "denied") {
        throw new AppError({
          domain: "github",
          kind: denialKind,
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
          kind: denialKind,
          message: "GitHub denied installation operation",
          context: { operation },
          cause: error,
        });
      }
    };
  }
  return {
    ...surface,
    getHead: guard("pullRequestsRead", surface.getHead.bind(surface)),
    getHeadSha: guard("pullRequestsRead", surface.getHeadSha.bind(surface)),
    getBotLogin: guard("pullRequestsRead", surface.getBotLogin.bind(surface)),
    getReviewCommitStatuses: guard("statusesRead", surface.getReviewCommitStatuses.bind(surface)),
    setAcknowledgementReaction: guard(
      "reactionsWrite",
      surface.setAcknowledgementReaction.bind(surface),
      true,
    ),
    replyAt: guard("commentsWrite", surface.replyAt.bind(surface), true),
    findProgressComment: guard("pullRequestsRead", surface.findProgressComment.bind(surface)),
    resolveProgressComment: guard("pullRequestsRead", surface.resolveProgressComment.bind(surface)),
    upsertProgressComment: guard(
      "commentsWrite",
      surface.upsertProgressComment.bind(surface),
      true,
    ),
    editComment: guard("commentsWrite", surface.editComment.bind(surface), true),
    listReviewComments: guard("pullRequestsRead", surface.listReviewComments.bind(surface)),
    listPullRequestReviews: guard("pullRequestsRead", surface.listPullRequestReviews.bind(surface)),
    setReviewCommitStatus: guard(
      "statusesWrite",
      surface.setReviewCommitStatus.bind(surface),
      true,
    ),
    publishThreadBatch: guard("reviewWrite", surface.publishThreadBatch.bind(surface), true),
    dismissPullRequestReview: guard(
      "reviewWrite",
      surface.dismissPullRequestReview.bind(surface),
      true,
    ),
    listInlineReviewThreads: guard(
      "pullRequestsRead",
      surface.listInlineReviewThreads.bind(surface),
    ),
    getReviewThread: guard("pullRequestsRead", surface.getReviewThread.bind(surface)),
    resolveInlineReviewThread: guard(
      "contentsWrite",
      surface.resolveInlineReviewThread.bind(surface),
      true,
      "review_thread_resolution_denied",
    ),
    unresolveInlineReviewThread: guard(
      "contentsWrite",
      surface.unresolveInlineReviewThread.bind(surface),
      true,
      "review_thread_resolution_denied",
    ),
    listChangedFiles: guard("pullRequestsRead", surface.listChangedFiles.bind(surface)),
    listCommitCompareFiles: guard("contentsRead", surface.listCommitCompareFiles.bind(surface)),
    getLabels: guard("labelsRead", surface.getLabels.bind(surface)),
    setLabels: guard("labelsWrite", surface.setLabels.bind(surface), true),
    startReviewCheck: guard("checksWrite", surface.startReviewCheck.bind(surface), true),
    findReviewCheck: guard("checksRead", surface.findReviewCheck.bind(surface)),
    finishReviewCheck: guard("checksWrite", surface.finishReviewCheck.bind(surface), true),
    getCiStatus: guard("pullRequestsRead", surface.getCiStatus.bind(surface)),
    listPullsForHead: guard("pullRequestsRead", surface.listPullsForHead.bind(surface)),
    listFailingActionsJobs: guard("actionsRead", surface.listFailingActionsJobs.bind(surface)),
    downloadActionsJobLogs: guard("actionsRead", surface.downloadActionsJobLogs.bind(surface)),
    gitCredentialAuth: guard("contentsRead", surface.gitCredentialAuth.bind(surface)),
    listConversationComments: guard(
      "pullRequestsRead",
      surface.listConversationComments.bind(surface),
    ),
    editReviewComment: guard("reviewWrite", surface.editReviewComment.bind(surface), true),
    updatePullRequest: guard("reviewWrite", surface.updatePullRequest.bind(surface), true),
    listPushedCommits: guard("pullRequestsRead", surface.listPushedCommits.bind(surface)),
    lookupGitHubUser: guard("pullRequestsRead", surface.lookupGitHubUser.bind(surface)),
  };
}
