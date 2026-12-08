import { isAppError } from "../errors/appError.ts";
import { isRecord } from "../util/typeGuards.ts";
import { isProvenInlineAnchorRejection } from "./githubErrors.ts";
import { httpStatus } from "./httpStatus.ts";

const rejectedClientStatuses = new Set<number | undefined>([400, 401, 403, 404]);

function hasAcceptanceMarker(value: unknown, accepted: boolean) {
  return isRecord(value) && (value.accepted === accepted || value.mutationAccepted === accepted);
}

export function hasAcceptedMutation(error: unknown) {
  const seen = new Set<object>();
  for (let current = error; isRecord(current) && !seen.has(current); current = current.cause) {
    seen.add(current);
    const response = isRecord(current.response) ? current.response : undefined;
    if (
      [current, current.data, response, response?.data].some((value) =>
        hasAcceptanceMarker(value, true),
      ) ||
      (isAppError(current) && hasAcceptanceMarker(current.context, true))
    ) {
      return true;
    }
  }
  return false;
}

export function isKnownNoAcceptanceMutationError(error: unknown) {
  if (!isRecord(error) || hasAcceptedMutation(error)) return false;

  const response = isRecord(error.response) ? error.response : undefined;
  return (
    [error, response, response?.data].some((value) => hasAcceptanceMarker(value, false)) ||
    (isAppError(error) &&
      error.code === "github.review_thread_resolution_denied" &&
      error.context.mutationAccepted === false) ||
    rejectedClientStatuses.has(httpStatus(error)) ||
    isProvenInlineAnchorRejection(error)
  );
}
