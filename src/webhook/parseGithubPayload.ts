import crypto from "node:crypto";
import * as v from "valibot";
import { AppError } from "../errors/appError.ts";
import { AUTOMATED_PR_ACTIONS } from "../settings/index.ts";
import {
  checkRunWebhookSchema,
  checkSuiteWebhookSchema,
  isApprovalReview,
  issueCommentWebhookSchema,
  pullRequestReviewCommentWebhookSchema,
  pullRequestReviewThreadWebhookSchema,
  pullRequestReviewWebhookSchema,
  pullRequestWebhookSchema,
  statusWebhookSchema,
  workflowRunWebhookSchema,
  type CheckRunWebhookPayload,
  type CheckSuiteWebhookPayload,
  type IssueCommentWebhookPayload,
  type PullRequestReviewCommentWebhookPayload,
  type PullRequestReviewThreadWebhookPayload,
  type PullRequestReviewWebhookPayload,
  type PullRequestWebhookPayload,
  type StatusWebhookPayload,
  type WorkflowRunWebhookPayload,
} from "./payloads.ts";

type WebhookSchemaError = v.ValiError<v.GenericSchema | v.GenericSchemaAsync>;

export class WebhookParseError extends AppError {
  readonly eventName: string;
  readonly valibotError?: WebhookSchemaError;

  constructor(message: string, eventName: string, valibotError?: WebhookSchemaError) {
    super({
      domain: "webhook",
      kind: "parse_failed",
      message,
      context: { eventName },
      cause: valibotError,
    });
    this.name = "WebhookParseError";
    this.eventName = eventName;
    this.valibotError = valibotError;
  }
}

export type ParsedGithubEvent =
  | { readonly name: "pull_request"; readonly data: PullRequestWebhookPayload }
  | { readonly name: "pull_request_review"; readonly data: PullRequestReviewWebhookPayload }
  | { readonly name: "issue_comment"; readonly data: IssueCommentWebhookPayload }
  | {
      readonly name: "pull_request_review_comment";
      readonly data: PullRequestReviewCommentWebhookPayload;
    }
  | {
      readonly name: "pull_request_review_thread";
      readonly data: PullRequestReviewThreadWebhookPayload;
    }
  | { readonly name: "workflow_run"; readonly data: WorkflowRunWebhookPayload }
  | { readonly name: "workflow_run_started"; readonly data: WorkflowRunWebhookPayload }
  | { readonly name: "check_suite"; readonly data: CheckSuiteWebhookPayload }
  | { readonly name: "check_run"; readonly data: CheckRunWebhookPayload }
  | { readonly name: "status"; readonly data: StatusWebhookPayload }
  | { readonly name: "ignored"; readonly data: unknown };

const CHECK_RUN_ACTIONS = new Set(["created", "completed"]);

export function verifyGithubWebhookSignature(
  secret: string,
  rawBody: Buffer,
  signatureHeader: string | undefined,
): boolean {
  if (!signatureHeader?.startsWith("sha256=")) return false;
  const expected = Buffer.from(
    crypto.createHmac("sha256", secret).update(rawBody).digest("hex"),
    "utf8",
  );
  const received = Buffer.from(signatureHeader.slice("sha256=".length), "utf8");
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

function parseOrThrow<T>(
  eventName: string,
  schema: v.GenericSchema<unknown, T>,
  payload: unknown,
): T {
  try {
    return v.parse(schema, payload);
  } catch (e) {
    if (e instanceof v.ValiError) throw new WebhookParseError(e.message, eventName, e);
    throw e;
  }
}

function payloadAction(payload: unknown): string | undefined {
  if (payload == null || typeof payload !== "object") return undefined;
  const action = (payload as { action?: unknown }).action;
  return typeof action === "string" ? action : undefined;
}

export function parseGithubPayload(eventName: string, payload: unknown): ParsedGithubEvent {
  const action = payloadAction(payload) ?? "";
  switch (eventName) {
    case "pull_request":
      return AUTOMATED_PR_ACTIONS.has(action)
        ? { name: "pull_request", data: parseOrThrow(eventName, pullRequestWebhookSchema, payload) }
        : { name: "ignored", data: payload };
    case "pull_request_review": {
      if (action !== "submitted") return { name: "ignored", data: payload };
      const parsed = parseOrThrow(eventName, pullRequestReviewWebhookSchema, payload);
      return isApprovalReview(parsed)
        ? { name: "pull_request_review", data: parsed }
        : { name: "ignored", data: payload };
    }
    case "issue_comment":
      return action === "created"
        ? {
            name: "issue_comment",
            data: parseOrThrow(eventName, issueCommentWebhookSchema, payload),
          }
        : { name: "ignored", data: payload };
    case "pull_request_review_comment":
      return action === "created"
        ? {
            name: "pull_request_review_comment",
            data: parseOrThrow(eventName, pullRequestReviewCommentWebhookSchema, payload),
          }
        : { name: "ignored", data: payload };
    case "pull_request_review_thread":
      return action === "resolved" || action === "unresolved"
        ? {
            name: "pull_request_review_thread",
            data: parseOrThrow(eventName, pullRequestReviewThreadWebhookSchema, payload),
          }
        : { name: "ignored", data: payload };
    case "workflow_run": {
      if (action !== "completed" && action !== "in_progress")
        return { name: "ignored", data: payload };
      const data = parseOrThrow(eventName, workflowRunWebhookSchema, payload);
      if (action === "in_progress") {
        return data.workflow_run.event === "pull_request"
          ? { name: "workflow_run_started", data }
          : { name: "ignored", data: payload };
      }
      return { name: "workflow_run", data };
    }
    case "check_suite":
      return action === "completed"
        ? { name: "check_suite", data: parseOrThrow(eventName, checkSuiteWebhookSchema, payload) }
        : { name: "ignored", data: payload };
    case "check_run":
      return CHECK_RUN_ACTIONS.has(action)
        ? { name: "check_run", data: parseOrThrow(eventName, checkRunWebhookSchema, payload) }
        : { name: "ignored", data: payload };
    case "status":
      return { name: "status", data: parseOrThrow(eventName, statusWebhookSchema, payload) };
    default:
      return { name: "ignored", data: payload };
  }
}
