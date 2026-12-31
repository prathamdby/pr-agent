import {
  classifyProviderError,
  isCancelAbortError,
  type ProviderErrorKind,
} from "../agent/providers.ts";
import {
  classifyGithubError,
  githubRequestPath,
  looksLikeGithubError,
  type GithubErrorKind,
} from "../github/githubErrors.ts";
import { allowlistedHttpStatus, httpStatus } from "../github/githubErrors.ts";
import { logWarn } from "../evlog.ts";
import { sanitizeLogMessage } from "../security/redact.ts";
import { isAppError, type AppError, type AppErrorDomain, type AppErrorKind } from "./appError.ts";

export type FailureDomain = "provider" | "github" | "internal" | "unknown";

export type ClassifiedErrorKind =
  | ProviderErrorKind
  | GithubErrorKind
  | "validation"
  | "publish"
  | "cancelled"
  | "superseded"
  | "git"
  | "unknown";

export type ClassifiedFailure = {
  readonly failureDomain: FailureDomain;
  readonly errorKind: ClassifiedErrorKind;
  readonly errorCode?: string;
  readonly errorMessage: string;
  readonly phase?: string;
  readonly toolName?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly causeChain?: readonly string[];
  readonly errorCount?: number;
  readonly httpStatus?: number;
  readonly requestPath?: string;
};

export type ClassifyFailureHints = {
  readonly domain?: FailureDomain;
  readonly phase?: string;
  readonly toolName?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly lifecycle?: "superseded" | "cancelled" | "stale_head";
  readonly errorCount?: number;
};

type InternalKind = Extract<ClassifiedErrorKind, "validation" | "publish">;

const INTERNAL_KINDS: {
  readonly [D in AppErrorDomain]?: { readonly [K in AppErrorKind<D>]?: InternalKind };
} = {
  operation_intent: { mutation_outcome_unknown: "publish" },
  review: {
    declare_duplicate_validation_failed: "validation",
    deterministic_finding_publish_failed: "publish",
    publish_summary_failed: "publish",
    publish_summary_semantic_validation_failed: "validation",
    publish_summary_validation_failed: "validation",
    publish_thread_failed: "publish",
    publish_thread_overlap_unanswered: "publish",
    publish_thread_source_required: "publish",
    publish_thread_validation_failed: "validation",
  },
};

const WORKSPACE_GIT_KINDS: Readonly<Record<string, ClassifiedErrorKind>> = {
  timeout: "timeout",
  auth: "auth",
  missing_ref: "not_found",
  git: "git",
};

const POSTHOG_SAFE_PHASES = new Set([
  "preflight",
  "db-read",
  "investigation",
  "pre_submit",
  "validation_repair",
  "publish_recovery",
  "plaintext_fallback",
  "recon",
  "specialist",
  "judgment",
  "synthesis",
  "publish",
  "ci_summary",
  "ask",
  "description",
  "verification",
]);

function rawMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) || String(error);
  } catch {
    return String(error);
  }
}

function walkErrors(error: unknown): unknown[] {
  const out: unknown[] = [];
  for (
    let cur = error;
    cur != null && out.length < 6;
    cur = cur instanceof Error ? cur.cause : undefined
  ) {
    out.push(cur);
  }
  return out;
}

function workspaceGitKind(error: AppError): ClassifiedErrorKind | null {
  if (error.code !== "pr_workspace.fetch_timeout" && error.code !== "pr_workspace.git_failed") {
    return null;
  }
  const fallback = error.code === "pr_workspace.fetch_timeout" ? "timeout" : "git";
  const kind = error.context.failureKind;
  return typeof kind === "string" && Object.hasOwn(WORKSPACE_GIT_KINDS, kind)
    ? (WORKSPACE_GIT_KINDS[kind] ?? fallback)
    : fallback;
}

function internalKind(error: AppError): InternalKind | undefined {
  const map: Partial<Record<string, InternalKind>> | undefined = INTERNAL_KINDS[error.domain];
  return map?.[error.kind];
}

function classifyChain(error: unknown): { domain: FailureDomain; kind: ClassifiedErrorKind } {
  const nodes = walkErrors(error);
  for (const node of nodes) {
    if (isCancelAbortError(node)) return { domain: "internal", kind: "cancelled" };
    if (!isAppError(node)) continue;
    const gitKind = workspaceGitKind(node);
    if (gitKind != null) return { domain: "internal", kind: gitKind };
    if (node.domain === "provider")
      return { domain: "provider", kind: classifyProviderError(node) };
    if (node.domain === "github") {
      const kind = classifyGithubError(node);
      if (kind !== "unknown") return { domain: "github", kind };
      const idx = nodes.indexOf(node);
      for (const inner of nodes.slice(idx + 1)) {
        if (isAppError(inner) && inner.domain !== "github") continue;
        const innerKind = classifyGithubError(inner);
        if (innerKind !== "unknown") return { domain: "github", kind: innerKind };
      }
      return { domain: "github", kind };
    }
    const ik = internalKind(node);
    if (node.domain === "operation_intent" && ik != null) return { domain: "internal", kind: ik };
  }
  for (const node of nodes) {
    if (looksLikeGithubError(node)) {
      const kind = classifyGithubError(node);
      if (kind !== "unknown") return { domain: "github", kind };
    }
  }
  for (const node of nodes) {
    const kind = classifyProviderError(node);
    if (kind !== "unknown") return { domain: isAppError(node) ? "internal" : "provider", kind };
    if (
      isAppError(node) &&
      (node.code === "review.orchestrator_send_failed" ||
        node.code === "runtime.session_send_failed")
    ) {
      const textKind = classifyProviderError(rawMessage(node));
      if (textKind !== "unknown") return { domain: "provider", kind: textKind };
    }
  }
  const appError = nodes.find(isAppError);
  return appError != null
    ? { domain: "internal", kind: internalKind(appError) ?? "unknown" }
    : { domain: "unknown", kind: "unknown" };
}

function nodeHttpStatus(node: unknown): number | undefined {
  const direct = httpStatus(node);
  if (direct != null) return allowlistedHttpStatus(direct);
  if (isAppError(node)) {
    const ctxStatus =
      typeof node.context.httpStatus === "number"
        ? node.context.httpStatus
        : typeof node.context.status === "number"
          ? node.context.status
          : undefined;
    return allowlistedHttpStatus(ctxStatus);
  }
  return undefined;
}

function finalize(
  error: unknown,
  failureDomain: FailureDomain,
  errorKind: ClassifiedErrorKind,
  hints?: ClassifyFailureHints,
): ClassifiedFailure {
  const nodes = walkErrors(error);
  const causeChain = nodes
    .slice(1)
    .map((cause) => sanitizeLogMessage(rawMessage(cause)))
    .filter((msg) => msg.length > 0);
  let http: { readonly httpStatus?: number; readonly requestPath?: string } = {};
  if (failureDomain === "github") {
    for (const node of nodes) {
      if (!looksLikeGithubError(node)) continue;
      const status = nodeHttpStatus(node);
      const requestPath = githubRequestPath(node);
      if (status != null || requestPath != null) {
        http = {
          ...(status != null ? { httpStatus: status } : {}),
          ...(requestPath != null ? { requestPath } : {}),
        };
        break;
      }
    }
  } else if (failureDomain === "provider") {
    for (const node of nodes) {
      const status = nodeHttpStatus(node);
      if (status != null) {
        http = { httpStatus: status };
        break;
      }
    }
  }
  return {
    failureDomain,
    errorKind,
    ...(isAppError(error) ? { errorCode: error.code } : {}),
    errorMessage: sanitizeLogMessage(rawMessage(error)),
    ...(hints?.phase != null ? { phase: hints.phase } : {}),
    ...(hints?.toolName != null ? { toolName: hints.toolName } : {}),
    ...(hints?.provider != null ? { provider: hints.provider } : {}),
    ...(hints?.model != null ? { model: hints.model } : {}),
    ...(causeChain.length > 0 ? { causeChain } : {}),
    ...(hints?.errorCount != null ? { errorCount: hints.errorCount } : {}),
    ...http,
  };
}

export function classifyFailure(error: unknown, hints?: ClassifyFailureHints): ClassifiedFailure {
  if (hints?.lifecycle === "superseded") return finalize(error, "internal", "superseded", hints);
  if (hints?.lifecycle === "cancelled" || hints?.lifecycle === "stale_head") {
    return finalize(error, "internal", "cancelled", hints);
  }
  if (hints?.domain === "github")
    return finalize(error, "github", classifyGithubError(error), hints);
  if (hints?.domain === "provider") {
    const nodes = walkErrors(error);
    const providerNode = nodes.find((node) => isAppError(node) && node.domain === "provider");
    const kind =
      providerNode !== undefined
        ? classifyProviderError(providerNode)
        : classifyProviderError(error);
    return finalize(
      error,
      "provider",
      kind === "unknown" && isAppError(error) ? classifyProviderError(rawMessage(error)) : kind,
      hints,
    );
  }
  if (hints?.domain === "internal") {
    const fromChain = classifyChain(error);
    return finalize(
      error,
      "internal",
      fromChain.domain === "internal" ? fromChain.kind : "unknown",
      hints,
    );
  }
  const classified = classifyChain(error);
  return finalize(error, classified.domain, classified.kind, hints);
}

export function posthogSafePhase(phase: string | undefined): string | undefined {
  if (phase == null || phase.length === 0) return undefined;
  if (POSTHOG_SAFE_PHASES.has(phase)) return phase;
  logWarn("posthog_unlisted_phase", { phase: sanitizeLogMessage(phase) });
  return undefined;
}

export function classifiedFailureLogFields(f: ClassifiedFailure): Record<string, unknown> {
  return {
    failureDomain: f.failureDomain,
    errorKind: f.errorKind,
    errorMessage: f.errorMessage,
    ...(f.errorCode != null ? { errorCode: f.errorCode } : {}),
    ...(f.phase != null ? { phase: f.phase } : {}),
    ...(f.toolName != null ? { toolName: f.toolName } : {}),
    ...(f.provider != null ? { provider: f.provider } : {}),
    ...(f.model != null ? { model: f.model } : {}),
    ...(f.causeChain != null ? { causeChain: f.causeChain } : {}),
    ...(f.errorCount != null ? { errorCount: f.errorCount } : {}),
    ...(f.httpStatus != null ? { httpStatus: f.httpStatus } : {}),
    ...(f.requestPath != null ? { requestPath: f.requestPath } : {}),
  };
}
