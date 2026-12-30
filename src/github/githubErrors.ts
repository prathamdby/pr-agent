import { isAppError } from "../errors/appError.ts";

type RecordLike = Record<string, unknown>;
const isObj = (v: unknown): v is RecordLike => typeof v === "object" && v !== null;

export type GithubErrorKind =
  | "auth"
  | "forbidden"
  | "not_found"
  | "validation"
  | "rate_limit"
  | "secondary_rate_limit"
  | "server_error"
  | "timeout"
  | "network"
  | "unknown";

export type LineResolutionPublishErrorHint = { path?: string; line?: number };

export function httpStatus(error: unknown): number | undefined {
  if (!isObj(error)) return undefined;
  if (typeof error.status === "number") return error.status;
  const response = isObj(error.response) ? error.response : undefined;
  return typeof response?.status === "number" ? response.status : undefined;
}

export function allowlistedHttpStatus(status: number | undefined): number | undefined {
  return status != null && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : undefined;
}

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<object>();
  let cur: unknown = error;
  for (let i = 0; i < 5 && cur != null; i += 1) {
    if (typeof cur === "object") {
      if (seen.has(cur)) break;
      seen.add(cur);
    }
    chain.push(cur);
    cur = cur instanceof Error ? cur.cause : isObj(cur) ? cur.cause : undefined;
  }
  return chain;
}

function validationErrors(error: unknown): RecordLike[] {
  if (!isObj(error)) return [];
  const resp = isObj(error.response) ? error.response : undefined;
  const data =
    (resp && isObj(resp.data) ? resp.data : undefined) ?? (isObj(error.data) ? error.data : error);
  return Array.isArray(data.errors) ? data.errors.filter(isObj) : [];
}

function hasFlag(error: unknown, expected: boolean): boolean {
  if (!isObj(error)) return false;
  const check = (o: RecordLike) => o.accepted === expected || o.mutationAccepted === expected;
  if (check(error)) return true;
  const resp = isObj(error.response) ? error.response : undefined;
  if (!resp) return false;
  if (check(resp)) return true;
  return isObj(resp.data) && check(resp.data);
}

const ANCHOR_MSG_RE =
  /line could not be resolved|path could not be resolved|pull request review thread line.*invalid|must be part of the diff/i;

export function isProvenInlineAnchorRejection(error: unknown): boolean {
  const chain = errorChain(error);
  if (chain.some((node) => hasFlag(node, true))) return false;
  return chain.some((node) => {
    if (httpStatus(node) !== 422) return false;
    const errs = validationErrors(node);
    return (
      errs.length > 0 &&
      errs.every(
        (e) =>
          (e.resource === undefined || e.resource === "PullRequestReview") &&
          e.code !== "already_exists" &&
          e.code !== "duplicate" &&
          typeof e.message === "string" &&
          ANCHOR_MSG_RE.test(e.message),
      )
    );
  });
}

export function isDuplicateCheckRunCreationError(error: unknown): boolean {
  if (httpStatus(error) !== 422) return false;
  return validationErrors(error).some(
    (e) =>
      (e.resource === undefined || e.resource === "CheckRun") &&
      (e.code === "already_exists" ||
        e.code === "duplicate" ||
        (e.code === "custom" &&
          typeof e.message === "string" &&
          /\b(?:already exists|duplicate)\b/i.test(e.message))),
  );
}

function allowlistedRequestPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const path = value.split("?")[0] ?? "";
  if (!path.startsWith("/") || path.startsWith("//")) return undefined;
  if (!/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/.test(path)) return undefined;
  return path.length > 200 ? path.slice(0, 200) : path;
}

function pathnameFromUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  try {
    return allowlistedRequestPath(new URL(value).pathname);
  } catch {
    return allowlistedRequestPath(value);
  }
}

export function githubRequestPath(error: unknown): string | undefined {
  if (!isObj(error)) return undefined;
  const req = isObj(error.request) ? error.request : undefined;
  const resp = isObj(error.response) ? error.response : undefined;
  return (
    pathnameFromUrl(req?.url) ?? allowlistedRequestPath(req?.path) ?? pathnameFromUrl(resp?.url)
  );
}

export function githubErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isObj(error) && "message" in error) return String(error.message);
  return String(error);
}

export function isSelfPullRequestReviewEventRejection(error: unknown): boolean {
  return errorChain(error).some((level) => {
    if (httpStatus(level) !== 422) return false;
    const resp = isObj(level) && isObj(level.response) ? level.response : undefined;
    const data = resp && isObj(resp.data) ? resp.data : undefined;
    const text =
      `${githubErrorMessage(level)} ${typeof data?.message === "string" ? data.message : ""}`.toLowerCase();
    return (
      text.includes("can not approve your own pull request") ||
      text.includes("can not request changes on your own pull request")
    );
  });
}

const TIMEOUT_ERROR_CODES = new Set([
  "etimedout",
  "esockettimedout",
  "und_err_connect_timeout",
  "und_err_headers_timeout",
  "und_err_body_timeout",
]);

const NETWORK_ERROR_CODES = new Set([
  "econnreset",
  "econnrefused",
  "enotfound",
  "eai_again",
  "epipe",
  "ehostunreach",
  "enetunreach",
  "err_socket_closed",
]);

function errorCodes(error: unknown): string[] {
  const codes: string[] = [];
  for (const node of errorChain(error)) {
    if (isObj(node) && typeof node.code === "string" && node.code.length > 0) {
      codes.push(node.code.toLowerCase());
    }
  }
  return codes;
}

function errorNames(error: unknown): string[] {
  const names: string[] = [];
  for (const node of errorChain(error)) {
    if (node instanceof Error && node.name.length > 0) {
      names.push(node.name.toLowerCase());
    } else if (isObj(node) && typeof node.name === "string" && node.name.length > 0) {
      names.push(node.name.toLowerCase());
    }
  }
  return names;
}

function errorText(error: unknown): string {
  const base =
    error instanceof Error ? `${error.name} ${error.message}` : githubErrorMessage(error);
  const resp = isObj(error) && isObj(error.response) ? error.response : undefined;
  const data = resp && isObj(resp.data) ? resp.data : undefined;
  const dataMessage = typeof data?.message === "string" ? data.message : "";
  return `${base} ${dataMessage}`.toLowerCase();
}

export function classifyGithubError(error: unknown): GithubErrorKind {
  if (
    isAppError(error) &&
    (error.code === "github.review_thread_resolution_denied" ||
      error.code === "github.essential_access_denied")
  ) {
    return "forbidden";
  }
  const text = errorText(error);
  const status = httpStatus(error);
  if (/secondary rate|abuse detection|exceeded a secondary rate limit/.test(text)) {
    return "secondary_rate_limit";
  }
  if (/api rate limit|\brate limit\b|\b429\b/.test(text) || status === 429) {
    return "rate_limit";
  }
  if (
    /resource not accessible by integration|insufficient.?scopes|requires.?authentication/.test(
      text,
    ) ||
    (status === 403 && /not accessible|forbidden/.test(text))
  ) {
    return "forbidden";
  }
  if (status === 401 || /\b401\b|unauthorized|bad credentials|authentication/.test(text))
    return "auth";
  if (status === 403 || /\b403\b|forbidden/.test(text)) return "forbidden";
  if (status === 404 || /\b404\b|not found/.test(text)) return "not_found";
  if (status === 422 || /validation failed|unprocessable entity|\b422\b/.test(text))
    return "validation";
  if (
    (status != null && status >= 500 && status <= 599) ||
    /\b50[0-4]\b|internal server error|bad gateway|service unavailable|gateway timeout/.test(text)
  ) {
    return "server_error";
  }
  const codes = errorCodes(error);
  const names = errorNames(error);
  if (
    codes.some((code) => TIMEOUT_ERROR_CODES.has(code)) ||
    names.some((name) => name === "aborterror" || name === "timeouterror") ||
    /\betimedout\b|\besockettimedout\b|\bund_err_connect_timeout\b|timed?\s*out|timeout|aborterror|timeouterror|deadline exceeded/.test(
      text,
    )
  ) {
    return "timeout";
  }
  if (
    codes.some((code) => NETWORK_ERROR_CODES.has(code)) ||
    /\beconnreset\b|\beconnrefused\b|\benotfound\b|\beai_again\b|\bepipe\b|\behostunreach\b|\benetunreach\b|fetch failed|socket hang up|network error|connection reset|connection refused/.test(
      text,
    )
  ) {
    return "network";
  }
  return "unknown";
}

export function isGithubRateLimitError(error: unknown): boolean {
  const kind = classifyGithubError(error);
  return kind === "rate_limit" || kind === "secondary_rate_limit";
}

export function looksLikeGithubError(error: unknown): boolean {
  if (isAppError(error)) return error.domain === "github";
  if (isObj(error)) {
    const req = isObj(error.request) ? error.request : undefined;
    const resp = isObj(error.response) ? error.response : undefined;
    const headers = isObj(resp?.headers) ? resp.headers : undefined;
    if (typeof headers?.["x-github-request-id"] === "string") return true;
    for (const url of [req?.url, resp?.url]) {
      if (typeof url !== "string") continue;
      try {
        if (new URL(url).hostname === "api.github.com") return true;
      } catch {}
    }
  }
  return /resource not accessible by integration|graphqlresponseerror|octokit|github api|secondary rate|api rate limit exceeded/.test(
    errorText(error),
  );
}

export function isKnownNoAcceptanceMutationError(error: unknown): boolean {
  if (isProvenInlineAnchorRejection(error)) return true;
  if (
    isAppError(error) &&
    (error.code === "github.review_thread_resolution_denied" ||
      error.code === "agent_work.execution_aborted" ||
      error.code === "agent_work.pr_actor_lease_lost") &&
    error.context.mutationAccepted === false
  ) {
    return true;
  }
  if (hasFlag(error, false)) return true;
  const status = httpStatus(error);
  return status === 400 || status === 401 || status === 403 || status === 404;
}

export function lineResolutionPublishErrorHint(
  error: unknown,
): LineResolutionPublishErrorHint | null {
  for (const node of errorChain(error)) {
    for (const detail of validationErrors(node)) {
      const hint: LineResolutionPublishErrorHint = {};
      if (typeof detail.path === "string" && detail.path.length > 0) hint.path = detail.path;
      const rawLine = detail.line ?? detail.original_line;
      const line =
        typeof rawLine === "number" && Number.isFinite(rawLine)
          ? rawLine
          : typeof rawLine === "string" && Number.isFinite(Number(rawLine))
            ? Number(rawLine)
            : null;
      if (line != null) hint.line = line;
      if (hint.path != null || hint.line != null) return hint;
    }
  }
  return null;
}

export function isLineResolutionPublishError(error: unknown): boolean {
  return /line could not be resolved|pull request review thread line.*invalid|must be part of the diff/i.test(
    githubErrorMessage(error),
  );
}

export function isInlineAnchorPublishError(error: unknown): boolean {
  return isLineResolutionPublishError(error) || isProvenInlineAnchorRejection(error);
}

export function isDefinitelyNoAcceptanceReviewError(error: unknown): boolean {
  return isKnownNoAcceptanceMutationError(error) || isLineResolutionPublishError(error);
}
