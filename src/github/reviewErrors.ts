import { isCancelAbortError } from "../agent/providers/providerErrors.ts";
import { isAppError } from "../errors/appError.ts";
import { githubErrorMessage, isProvenInlineAnchorRejection } from "./githubErrors.ts";
import { httpStatus } from "./httpStatus.ts";
import { hasAcceptedMutation, isKnownNoAcceptanceMutationError } from "./mutationErrorContract.ts";

const HINT_CAUSE_DEPTH = 5;

function objectValue(value: unknown, key: string) {
  if (typeof value !== "object" || value == null) return undefined;
  return Reflect.get(value, key) as unknown;
}

function numericValue(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export type LineResolutionPublishErrorHint = {
  path?: string;
  line?: number;
};

function hintAtErrorLevel(error: unknown) {
  const errors = objectValue(objectValue(objectValue(error, "response"), "data"), "errors");
  if (!Array.isArray(errors)) return null;

  for (const detail of errors) {
    const path = objectValue(detail, "path");
    const line = objectValue(detail, "line") ?? objectValue(detail, "original_line");
    const hint: LineResolutionPublishErrorHint = {};
    if (typeof path === "string" && path.length > 0) hint.path = path;
    const parsedLine = numericValue(line);
    if (parsedLine != null) hint.line = parsedLine;
    if (hint.path != null || hint.line != null) return hint;
  }
  return null;
}

export function lineResolutionPublishErrorHint(error: unknown) {
  const seen = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < HINT_CAUSE_DEPTH && current != null; depth += 1) {
    if (typeof current === "object") {
      if (seen.has(current)) break;
      seen.add(current);
    }
    const hint = hintAtErrorLevel(current);
    if (hint != null) return hint;
    current = objectValue(current, "cause");
  }
  return null;
}

export function isLineResolutionPublishError(error: unknown) {
  const message = githubErrorMessage(error);
  return (
    /line could not be resolved/i.test(message) ||
    /pull request review thread line.*invalid/i.test(message) ||
    /must be part of the diff/i.test(message)
  );
}

function isReviewLineRejection(error: unknown) {
  const responseStatus = httpStatus(objectValue(error, "response"));
  return (
    httpStatus(error) === 422 &&
    (responseStatus === undefined || responseStatus === 422) &&
    isLineResolutionPublishError(error)
  );
}

export function isInlineAnchorPublishError(error: unknown) {
  return (
    !hasAcceptedMutation(error) &&
    (isReviewLineRejection(error) || isProvenInlineAnchorRejection(error))
  );
}

export function isDefinitelyNoAcceptanceReviewError(error: unknown) {
  return isKnownNoAcceptanceMutationError(error) || isInlineAnchorPublishError(error);
}

export function publicationAttemptRejected(error: unknown) {
  if (isCancelAbortError(error)) return false;
  if (isAppError(error)) {
    if (
      error.code === "agent_work.pr_actor_lease_lost" ||
      error.code === "operation_intent.mutation_outcome_unknown"
    ) {
      return false;
    }
    if (error.code === "operation_intent.mutation_failed") return true;
  }
  return isDefinitelyNoAcceptanceReviewError(error);
}
