import { AppError } from "../../errors/appError.ts";
import type { ReplyTarget } from "../../agentWork/types.ts";
import { operationIntentMarker } from "../../agentWork/publishOnce.ts";
import { findCommentIdByMarker, type PrSurface } from "../../github/prSurface.ts";
import { redactOutboundSecrets } from "../../security/redact.ts";
import {
  ASK_TRUNCATED_NOTICE,
  BOT_META_PATTERNS,
  SENSITIVE_PATH_PATTERNS,
} from "../../settings/index.ts";
import { isRecord } from "../../util/typeGuards.ts";

export type AskQuestionIntent = "code" | "bot_meta";

export function classifyAskQuestionIntent(question: string): AskQuestionIntent {
  const trimmed = question.trim();
  return BOT_META_PATTERNS.some((pattern) => pattern.test(trimmed)) ? "bot_meta" : "code";
}

const COMBINED_SENSITIVE_PATH_RE = new RegExp(
  SENSITIVE_PATH_PATTERNS.map((p) => `(?:${p.source})`).join("|"),
  "i",
);

export function isSensitivePath(path: string): boolean {
  const normalized = path.includes("\\") ? path.replace(/\\/g, "/") : path;
  return COMBINED_SENSITIVE_PATH_RE.test(normalized);
}

export type AskPathGate = {
  readonly prChangedPaths: ReadonlySet<string>;
  readonly addPaths: (paths: Iterable<string>) => void;
};

export function createAskPathGate(): AskPathGate {
  const prChangedPaths = new Set<string>();
  return {
    prChangedPaths,
    addPaths(paths: Iterable<string>) {
      for (const p of paths) prChangedPaths.add(p);
    },
  };
}

export function pathAllowedForAsk(path: string, gate: AskPathGate): boolean {
  return !isSensitivePath(path) || gate.prChangedPaths.has(path);
}

export function assertPathAllowedForAsk(path: string, gate: AskPathGate) {
  if (pathAllowedForAsk(path, gate)) return;
  throw new AppError({
    domain: "ask",
    kind: "sensitive_path_blocked",
    message: `getFileContent blocked for sensitive path "${path}" (not in this PR's changed files). Ask about files touched by the PR instead.`,
    context: { path },
  });
}

function redactEmailsInJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactEmailsInJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "blame" && typeof v === "string") {
        out[k] = redactPorcelainBlame(v);
        continue;
      }
      out[k] =
        k === "authorEmail" || k === "email"
          ? v == null
            ? v
            : "[redacted]"
          : redactEmailsInJson(v);
    }
    return out;
  }
  return value;
}

export function sanitizeToolResultForAsk(toolName: string, result: unknown): unknown {
  return toolName === "getWorkspaceBlame" ? redactEmailsInJson(result) : result;
}

export function redactPorcelainBlame(text: string): string {
  return text.replace(/^(author-mail|committer-mail) .+$/gm, "$1 [redacted]");
}

export function sanitizeAskAnswerText(text: string): string {
  let out = redactOutboundSecrets(text.trim()).replace(/\n\//g, "\n /").replace(/\r\//g, "\r /");
  if (out.startsWith("/")) out = ` ${out}`;
  return out;
}

export function formatAskReply(params: {
  question: string;
  answer: string;
  replyTarget: ReplyTarget;
  truncated?: boolean;
}): string {
  const sanitized = sanitizeAskAnswerText(params.answer);
  const answer = params.truncated ? `${sanitized}\n\n${ASK_TRUNCATED_NOTICE}` : sanitized;
  if (params.replyTarget.kind === "inlineReviewThread") return answer;
  const question = redactOutboundSecrets(params.question.trim());
  return [`**Question:** ${question}`, "", "**Answer:**", "", answer].join("\n");
}

export type RecoveredAskReply = {
  readonly commentId: number;
  readonly targetKind: ReplyTarget["kind"];
};

export function askReplyBodyWithOperationMarker(
  body: string,
  operationKey: string,
  operationInstance: string,
): string {
  return `${operationIntentMarker(operationKey, operationInstance)}\n${body}`;
}

export function askReplyCommentIdFromIntentDetail(
  detail: Record<string, unknown> | undefined,
): number | null {
  if (!detail || !("__result" in detail) || !isRecord(detail.__result)) return null;
  return typeof detail.__result.commentId === "number" ? detail.__result.commentId : null;
}

export function askReplyBodyMatchesQuestion(
  body: string,
  question: string,
  replyTarget: ReplyTarget,
): boolean {
  if (replyTarget.kind === "inlineReviewThread") return false;
  const redactedQuestion = redactOutboundSecrets(question.trim());
  return Boolean(
    redactedQuestion &&
    body.includes(`**Question:** ${redactedQuestion}`) &&
    body.includes("**Answer:**"),
  );
}

export async function findExistingAskReplyComment(params: {
  readonly prSurface: PrSurface;
  readonly replyTarget: ReplyTarget;
  readonly question: string;
  readonly botLogin: string;
  readonly operationKey?: string;
  readonly operationInstance?: string;
}): Promise<RecoveredAskReply | null> {
  const { prSurface, replyTarget, question, botLogin, operationKey, operationInstance } = params;
  const comments =
    replyTarget.kind === "inlineReviewThread"
      ? (await prSurface.listReviewComments()).comments
      : (await prSurface.listConversationComments()).comments;
  const marker =
    operationKey != null && operationInstance != null
      ? operationIntentMarker(operationKey, operationInstance)
      : null;
  if (marker != null) {
    const commentId = findCommentIdByMarker(comments, marker, (comment) => {
      if (comment.authorLogin !== botLogin) return false;
      return (
        replyTarget.kind !== "inlineReviewThread" ||
        comment.inReplyToId === replyTarget.inReplyToCommentId
      );
    });
    if (commentId != null) return { commentId, targetKind: replyTarget.kind };
  }
  if (operationKey != null || replyTarget.kind !== "prConversation") return null;
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const comment = comments[i];
    if (
      comment &&
      comment.authorLogin === botLogin &&
      askReplyBodyMatchesQuestion(comment.body, question, replyTarget)
    ) {
      return { commentId: comment.id, targetKind: replyTarget.kind };
    }
  }
  return null;
}
