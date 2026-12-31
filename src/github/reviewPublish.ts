import { installationOctokit } from "./appAuth.ts";
import { AppError } from "../errors/appError.ts";
import { httpStatus } from "./githubErrors.ts";
import { stopPaginatedPage } from "./appAuth.ts";
import {
  CHECK_RUNS_MAX_PAGES,
  CHECK_RUNS_PAGE_SIZE,
  COMMENTS_PAGE_SIZE,
  COMMENT_PAGINATION_MAX_PAGES,
  OWN_COMMIT_STATUS_CONTEXT,
  REVIEW_SUMMARY_SENTINEL,
} from "../settings/index.ts";

export type InlineReviewComment = {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
};

export type ReviewCheckRunConclusion =
  | "success"
  | "failure"
  | "neutral"
  | "cancelled"
  | "action_required";

export async function findReviewCheckRunByName(
  token: string,
  owner: string,
  repo: string,
  headSha: string,
  name: string,
  externalId: string,
  expiresAtTs?: number,
): Promise<{ id: number; url: string | null } | null> {
  const octokit = installationOctokit(token, expiresAtTs);
  const checkPage = { page: 0, truncated: false };
  const runs = await octokit.paginate(
    octokit.rest.checks.listForRef,
    {
      owner,
      repo,
      ref: headSha,
      filter: "all",
      check_name: name,
      per_page: CHECK_RUNS_PAGE_SIZE,
    },
    (response, done) =>
      stopPaginatedPage(checkPage, response.data, CHECK_RUNS_PAGE_SIZE, CHECK_RUNS_MAX_PAGES, done),
  );
  const truncated = checkPage.truncated;
  if (truncated) {
    throw new AppError({
      domain: "github",
      kind: "review_check_lookup_incomplete",
      message: "Review check lookup was truncated before identity could be confirmed",
      context: { owner, repo, headSha, name, externalId },
    });
  }
  const matches = runs.filter(
    (check) =>
      check.name === name && check.head_sha === headSha && check.external_id === externalId,
  );
  const [run] = matches;
  if (matches.length !== 1 || !run) return null;
  return { id: run.id, url: run.html_url ?? null };
}

export async function createReviewCheckRun(
  token: string,
  owner: string,
  repo: string,
  params: {
    name: string;
    headSha: string;
    externalId: string;
    summary: string;
  },
  expiresAtTs?: number,
): Promise<{ id: number; url: string | null }> {
  const octokit = installationOctokit(token, expiresAtTs);
  const { data } = await octokit.rest.checks.create({
    owner,
    repo,
    name: params.name,
    head_sha: params.headSha,
    status: "in_progress",
    started_at: new Date().toISOString(),
    external_id: params.externalId,
    output: {
      title: params.name,
      summary: params.summary,
    },
    request: { retries: 0 },
  });
  return { id: data.id, url: data.html_url ?? null };
}

export async function updateReviewCheckRun(
  token: string,
  owner: string,
  repo: string,
  checkRunId: number,
  params: {
    name: string;
    conclusion: ReviewCheckRunConclusion;
    completedAt: string;
    summary: string;
    detailsUrl?: string;
  },
  expiresAtTs?: number,
) {
  const octokit = installationOctokit(token, expiresAtTs);
  await octokit.rest.checks.update({
    owner,
    repo,
    check_run_id: checkRunId,
    name: params.name,
    status: "completed",
    conclusion: params.conclusion,
    completed_at: params.completedAt,
    details_url: params.detailsUrl,
    output: {
      title: params.name,
      summary: params.summary,
    },
  });
}

export async function createPullRequestReviewWithComments(
  token: string,
  owner: string,
  repo: string,
  pullNumber: number,
  params: {
    body: string;
    event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
    comments?: InlineReviewComment[];
    commitId?: string;
  },
  expiresAtTs?: number,
): Promise<{ id: number; url: string }> {
  const octokit = installationOctokit(token, expiresAtTs);
  const { data } = await octokit.rest.pulls.createReview({
    owner,
    repo,
    pull_number: pullNumber,
    body: params.body,
    event: params.event,
    comments: params.comments,
    commit_id: params.commitId,
    request: { retries: 0 },
  });
  return { id: data.id, url: data.html_url };
}

export async function dismissPullRequestReview(
  token: string,
  owner: string,
  repo: string,
  pullNumber: number,
  params: {
    readonly reviewId: number;
    readonly message: string;
  },
  expiresAtTs?: number,
) {
  const octokit = installationOctokit(token, expiresAtTs);
  await octokit.rest.pulls.dismissReview({
    owner,
    repo,
    pull_number: pullNumber,
    review_id: params.reviewId,
    message: params.message,
  });
}

export type IssueCommentRef = { id: number; url: string; authorId?: number };
export type IssueCommentWithBody = IssueCommentRef & {
  readonly body: string;
  readonly authorId: number;
};
export type ResolvedSummaryCommentRef = IssueCommentWithBody & {
  source: "hint" | "scan";
};

function hasValidBotUserId(botUserId: number | null | undefined): botUserId is number {
  return typeof botUserId === "number" && Number.isSafeInteger(botUserId) && botUserId > 0;
}

function isVerifiedBotCommentAuthor(
  user: { readonly id?: number | null } | null | undefined,
  botUserId: number | null | undefined,
): botUserId is number {
  return hasValidBotUserId(botUserId) && user?.id === botUserId;
}

export async function getIssueCommentIfSentinel(
  token: string,
  owner: string,
  repo: string,
  commentId: number,
  sentinel: string,
  expiresAtTs?: number,
  botUserId?: number,
): Promise<IssueCommentWithBody | null> {
  if (!hasValidBotUserId(botUserId)) return null;
  const octokit = installationOctokit(token, expiresAtTs);
  try {
    const { data } = await octokit.rest.issues.getComment({
      owner,
      repo,
      comment_id: commentId,
    });
    if (!isVerifiedBotCommentAuthor(data.user, botUserId)) return null;
    const body = data.body ?? "";
    if (!body.startsWith(sentinel)) return null;
    return { id: data.id, url: data.html_url, body, authorId: botUserId };
  } catch (e: unknown) {
    const status = httpStatus(e);
    if (status === 404) return null;
    throw e;
  }
}

export async function findIssueCommentBySentinel(
  token: string,
  owner: string,
  repo: string,
  issueNumber: number,
  sentinel: string,
  expiresAtTs?: number,
  botUserId?: number,
): Promise<IssueCommentWithBody | null> {
  if (!hasValidBotUserId(botUserId)) return null;
  const octokit = installationOctokit(token, expiresAtTs);
  let lastMatch: IssueCommentWithBody | null = null;

  const commentPage = { page: 0, truncated: false };
  const pages = await octokit.paginate(
    octokit.rest.issues.listComments,
    { owner, repo, issue_number: issueNumber, per_page: COMMENTS_PAGE_SIZE },
    (response, done) =>
      stopPaginatedPage(
        commentPage,
        response.data,
        COMMENTS_PAGE_SIZE,
        COMMENT_PAGINATION_MAX_PAGES,
        done,
      ),
  );

  for (const c of pages) {
    if (!isVerifiedBotCommentAuthor(c.user, botUserId)) continue;
    const body = c.body ?? "";
    if (body.startsWith(sentinel)) {
      lastMatch = { id: c.id, url: c.html_url, body, authorId: botUserId };
    }
  }

  return lastMatch;
}

export async function resolveVerifiedSummaryCommentRef(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  sentinel: string,
  hintCommentId?: number | null,
  expiresAtTs?: number,
  botUserId?: number,
): Promise<ResolvedSummaryCommentRef | null> {
  if (!hasValidBotUserId(botUserId)) return null;
  if (hintCommentId != null) {
    const verified = await getIssueCommentIfSentinel(
      token,
      owner,
      repo,
      hintCommentId,
      sentinel,
      expiresAtTs,
      botUserId,
    );
    if (verified) return { ...verified, source: "hint" };
  }
  const found = await findIssueCommentBySentinel(
    token,
    owner,
    repo,
    prNumber,
    sentinel,
    expiresAtTs,
    botUserId,
  );
  return found ? { ...found, source: "scan" } : null;
}

async function createIssueComment(
  token: string,
  owner: string,
  repo: string,
  issueNumber: number,
  body: string,
  expiresAtTs?: number,
): Promise<{ id: number; url: string }> {
  const octokit = installationOctokit(token, expiresAtTs);
  const { data } = await octokit.rest.issues.createComment({
    owner,
    repo,
    issue_number: issueNumber,
    body,
    request: { retries: 0 },
  });
  return { id: data.id, url: data.html_url };
}

export async function updateIssueComment(
  token: string,
  owner: string,
  repo: string,
  commentId: number,
  body: string,
  expiresAtTs?: number,
) {
  const octokit = installationOctokit(token, expiresAtTs);
  await octokit.rest.issues.updateComment({
    owner,
    repo,
    comment_id: commentId,
    body,
    request: { retries: 0 },
  });
}

export async function upsertReviewSummaryComment(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  body: string,
  sentinel: string = REVIEW_SUMMARY_SENTINEL,
  knownExisting?: IssueCommentRef | null,
  expiresAtTs?: number,
  botUserId?: number,
): Promise<{ id: number; updated: boolean }> {
  let existing: IssueCommentRef | null = null;
  if (knownExisting != null && hasValidBotUserId(botUserId)) {
    if (knownExisting.authorId === botUserId) {
      existing = knownExisting;
    } else {
      existing = await getIssueCommentIfSentinel(
        token,
        owner,
        repo,
        knownExisting.id,
        sentinel,
        expiresAtTs,
        botUserId,
      );
    }
  } else if (hasValidBotUserId(botUserId)) {
    existing = await findIssueCommentBySentinel(
      token,
      owner,
      repo,
      prNumber,
      sentinel,
      expiresAtTs,
      botUserId,
    );
  }
  if (existing) {
    await updateIssueComment(token, owner, repo, existing.id, body, expiresAtTs);
    return { id: existing.id, updated: true };
  }
  const created = await createIssueComment(token, owner, repo, prNumber, body, expiresAtTs);
  return { id: created.id, updated: false };
}

export async function listPullRequestLabels(
  token: string,
  owner: string,
  repo: string,
  pullNumber: number,
  expiresAtTs?: number,
): Promise<string[]> {
  const octokit = installationOctokit(token, expiresAtTs);
  const labelPage = { page: 0, truncated: false };
  const labels = await octokit.paginate(
    octokit.rest.issues.listLabelsOnIssue,
    { owner, repo, issue_number: pullNumber, per_page: COMMENTS_PAGE_SIZE },
    (response, done) =>
      stopPaginatedPage(
        labelPage,
        response.data,
        COMMENTS_PAGE_SIZE,
        COMMENT_PAGINATION_MAX_PAGES,
        done,
      ),
  );
  return labels.map((l) => l.name);
}

export async function setPullRequestLabels(
  token: string,
  owner: string,
  repo: string,
  pullNumber: number,
  labels: string[],
  expiresAtTs?: number,
) {
  const octokit = installationOctokit(token, expiresAtTs);
  await octokit.rest.issues.setLabels({
    owner,
    repo,
    issue_number: pullNumber,
    labels,
  });
}

export async function setReviewCommitStatus(
  token: string,
  owner: string,
  repo: string,
  sha: string,
  params: {
    state: "success" | "failure" | "error" | "pending";
    description: string;
    targetUrl?: string;
  },
  expiresAtTs?: number,
) {
  const octokit = installationOctokit(token, expiresAtTs);
  await octokit.rest.repos.createCommitStatus({
    owner,
    repo,
    sha,
    state: params.state,
    context: OWN_COMMIT_STATUS_CONTEXT,
    description: params.description.slice(0, 140),
    target_url: params.targetUrl,
  });
}
