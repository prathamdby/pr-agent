import * as v from "valibot";
import type { CodeAnchor } from "../agentWork/types.ts";
import {
  GITHUB_INT32_ID_MAX,
  GITHUB_LOGIN_MAX_CHARS,
  GITHUB_REPO_NAME_MAX_CHARS,
  GITHUB_SAFE_ID_MAX,
} from "../settings/index.ts";

const prNumber = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(GITHUB_INT32_ID_MAX));
const safeId = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(GITHUB_SAFE_ID_MAX));
const login = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(GITHUB_LOGIN_MAX_CHARS),
  v.regex(
    /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/,
    "Expected a valid GitHub login",
  ),
  v.check(
    (value) => !value.replace(/\[bot\]$/, "").includes("--"),
    "GitHub login cannot contain consecutive hyphens",
  ),
);
const repoName = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(GITHUB_REPO_NAME_MAX_CHARS),
  v.regex(/^[A-Za-z0-9._-]+$/, "Expected a valid GitHub repository name"),
  v.check((value) => value !== "." && value !== "..", "Repository name cannot be a dot segment"),
);
const sha = v.pipe(
  v.string(),
  v.regex(/^[0-9a-fA-F]{40}$/, "Expected a 40-character hexadecimal commit SHA"),
);
const actorType = v.optional(
  v.pipe(
    v.string(),
    v.check((value) => value.trim().length > 0, "Actor type cannot be empty"),
  ),
);

const user = v.object({ id: safeId, login: v.nullish(login) });
const installation = v.object({ id: safeId });
const repository = v.object({
  id: safeId,
  owner: v.object({ login }),
  name: repoName,
  size: v.optional(v.pipe(v.number(), v.finite(), v.minValue(0))),
});
const ciHeadPr = v.object({ number: prNumber, head: v.object({ sha }) });
const ciHeadRun = v.object({
  id: safeId,
  head_sha: sha,
  status: v.string(),
  conclusion: v.nullable(v.string()),
  pull_requests: v.optional(v.array(ciHeadPr), []),
  app: v.optional(v.object({ id: safeId })),
});

const lifecycleTimestamp = v.pipe(
  v.string(),
  v.isoTimestamp(),
  v.check(
    (value) =>
      value.endsWith("Z") &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString().slice(0, 19) === value.slice(0, 19),
    "Expected a valid UTC lifecycle timestamp",
  ),
);

export const pullRequestWebhookSchema = v.pipe(
  v.object({
    action: v.string(),
    installation,
    repository,
    before: v.optional(sha),
    pull_request: v.object({
      number: prNumber,
      author_association: v.nullish(v.string()),
      head: v.object({ sha, repo: v.nullish(v.object({ id: v.nullish(safeId) })) }),
      base: v.optional(v.object({ repo: v.nullish(v.object({ id: v.nullish(safeId) })) })),
      merged: v.optional(v.boolean(), false),
      state: v.optional(v.picklist(["open", "closed"])),
      updated_at: v.optional(lifecycleTimestamp),
    }),
  }),
  v.check((data) => {
    if (data.action !== "closed" && data.action !== "reopened") return true;
    const pr = data.pull_request;
    return (
      pr.updated_at != null &&
      (data.action === "closed" ? pr.state === "closed" : pr.state === "open" && !pr.merged)
    );
  }, "Close and reopen require consistent lifecycle state and observation time"),
);

export const pullRequestReviewWebhookSchema = v.object({
  action: v.string(),
  installation,
  repository,
  pull_request: v.object({ number: prNumber, head: v.object({ sha }) }),
  review: v.object({
    id: safeId,
    state: v.string(),
    user: v.object({ ...user.entries, type: actorType }),
    author_association: v.nullish(v.string()),
  }),
});

export const issueCommentWebhookSchema = v.object({
  action: v.string(),
  installation,
  repository,
  issue: v.pipe(
    v.object({ number: prNumber, pull_request: v.unknown() }),
    v.check((i) => i.pull_request != null, "issue must belong to a pull request"),
  ),
  comment: v.object({
    id: safeId,
    user: v.object({ ...user.entries, type: actorType }),
    author_association: v.nullish(v.string()),
    body: v.nullish(v.string()),
    in_reply_to_id: v.nullish(safeId),
  }),
});

export const pullRequestReviewCommentWebhookSchema = v.object({
  action: v.string(),
  installation,
  repository,
  pull_request: v.object({
    number: prNumber,
    head: v.optional(v.object({ repo: v.nullish(v.object({ id: v.nullish(safeId) })) })),
    base: v.optional(v.object({ repo: v.nullish(v.object({ id: v.nullish(safeId) })) })),
  }),
  comment: v.object({
    id: safeId,
    user: v.object({ ...user.entries, type: actorType }),
    author_association: v.nullish(v.string()),
    body: v.nullish(v.string()),
    in_reply_to_id: v.nullish(safeId),
    pull_request_review_id: v.nullish(safeId),
    path: v.optional(v.string()),
    line: v.nullish(v.number()),
    start_line: v.optional(v.nullable(v.number())),
    side: v.optional(v.picklist(["LEFT", "RIGHT"])),
    diff_hunk: v.optional(v.string()),
  }),
});

export const pullRequestReviewThreadWebhookSchema = v.object({
  action: v.string(),
  installation,
  repository,
  pull_request: v.object({
    number: prNumber,
    author_association: v.optional(v.nullable(v.string())),
  }),
  sender: v.optional(
    v.object({
      ...user.entries,
      type: actorType,
      author_association: v.optional(v.nullable(v.string())),
    }),
  ),
  thread: v.optional(
    v.object({
      node_id: v.optional(v.string()),
      comments: v.optional(v.array(v.object({ id: safeId }))),
    }),
  ),
});

export const workflowRunWebhookSchema = v.object({
  action: v.string(),
  installation,
  repository,
  workflow_run: v.object({ ...ciHeadRun.entries, event: v.optional(v.string()) }),
});

export const checkSuiteWebhookSchema = v.object({
  action: v.string(),
  installation,
  repository,
  check_suite: ciHeadRun,
});

export const checkRunWebhookSchema = v.object({
  action: v.string(),
  installation,
  repository,
  check_run: v.object({
    id: safeId,
    head_sha: sha,
    status: v.string(),
    conclusion: v.nullable(v.string()),
    name: v.string(),
    html_url: v.optional(v.nullable(v.string())),
    started_at: v.optional(v.nullable(v.string())),
    completed_at: v.optional(v.nullable(v.string())),
    external_id: v.optional(v.nullable(v.string())),
    app: v.optional(v.object({ id: safeId })),
    pull_requests: v.optional(v.array(ciHeadPr), []),
  }),
});

export const statusWebhookSchema = v.object({
  sha,
  state: v.string(),
  context: v.string(),
  description: v.optional(v.nullable(v.string())),
  target_url: v.optional(v.nullable(v.string())),
  created_at: v.optional(v.string()),
  updated_at: v.optional(v.string()),
  installation,
  repository,
});

export type PullRequestWebhookPayload = v.InferOutput<typeof pullRequestWebhookSchema>;
export type PullRequestReviewWebhookPayload = v.InferOutput<typeof pullRequestReviewWebhookSchema>;
export type IssueCommentWebhookPayload = v.InferOutput<typeof issueCommentWebhookSchema>;
export type PullRequestReviewCommentWebhookPayload = v.InferOutput<
  typeof pullRequestReviewCommentWebhookSchema
>;
export type PullRequestReviewThreadWebhookPayload = v.InferOutput<
  typeof pullRequestReviewThreadWebhookSchema
>;
export type WorkflowRunWebhookPayload = v.InferOutput<typeof workflowRunWebhookSchema>;
export type CheckSuiteWebhookPayload = v.InferOutput<typeof checkSuiteWebhookSchema>;
export type CheckRunWebhookPayload = v.InferOutput<typeof checkRunWebhookSchema>;
export type StatusWebhookPayload = v.InferOutput<typeof statusWebhookSchema>;

export function isApprovalReview(data: PullRequestReviewWebhookPayload): boolean {
  return data.action === "submitted" && data.review.state.toLowerCase() === "approved";
}

export function codeAnchorFromReviewComment(
  comment: PullRequestReviewCommentWebhookPayload["comment"],
): CodeAnchor | undefined {
  if (comment.path == null || comment.line == null) return undefined;
  return {
    path: comment.path,
    line: comment.line,
    startLine: comment.start_line ?? undefined,
    side: comment.side,
    diffHunk: comment.diff_hunk,
  };
}

export function prNumbersForCiHead(
  headSha: string,
  pullRequests: readonly { readonly number: number; readonly head: { readonly sha: string } }[],
): number[] {
  return [...new Set(pullRequests.filter((pr) => pr.head.sha === headSha).map((pr) => pr.number))];
}
