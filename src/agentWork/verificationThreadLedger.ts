import type { Pool } from "pg";
import type { VerificationFailureSurface } from "../review/ci.ts";
import { isUsableReviewTimestamp } from "../review/run/reviewPriorFeedback.ts";
import { VERIFICATION_PUBLISH_LENS } from "../settings/index.ts";
import { isRecord } from "../util/typeGuards.ts";
import type { DurableExecutionResult } from "./durableJob.ts";
import { createPublishContext } from "./publishOnce.ts";
import {
  matchesVerificationThreadCompletion,
  parseVerificationThreadCompletion,
  type VerificationThreadCompletion,
  type VerificationThreadVerdict,
} from "./publishRecordRepository.ts";
export { matchesVerificationThreadCompletion, type VerificationThreadCompletion };

export type { VerificationFailureSurface };

export const VERIFICATION_DEGRADATION_REASONS = [
  "thread_resolution_degraded",
  "thread_resolution_denied",
  "compare_files_truncated",
  "verdict_mapping_incomplete",
  "inventory_narrowed",
  "stale_head",
  "objection_answers_capped",
  "objection_detection_incomplete",
] as const;

export type VerificationDegradationReason = (typeof VERIFICATION_DEGRADATION_REASONS)[number];

export type VerificationHeadFreshness =
  | { readonly kind: "fresh" }
  | { readonly kind: "stale"; readonly boundHeadSha: string; readonly latestHeadSha: string };

export function verificationHeadFreshness(
  boundHeadSha: string,
  latestHeadSha: string,
): VerificationHeadFreshness {
  return boundHeadSha === latestHeadSha
    ? { kind: "fresh" }
    : { kind: "stale", boundHeadSha, latestHeadSha };
}

export const STALE_VERIFICATION_RESULT = {
  kind: "completed",
  degradation: ["stale_head"] satisfies readonly VerificationDegradationReason[],
} as const satisfies DurableExecutionResult;

export type VerificationFailureSignal = {
  readonly headSha: string;
  readonly commentId: number;
  readonly surface: VerificationFailureSurface;
};

export type VerificationObjectionJournalEntry = {
  readonly commentId: number;
  readonly updatedAt: string;
  readonly decision: "concede" | "hold" | "not_objection";
  readonly answerCommentId?: number;
};

export type VerificationThreadState = {
  readonly stubCommentId?: number;
  readonly lastVerdict: VerificationThreadVerdict;
  readonly lastHeadSha?: string;
  readonly terminal?: boolean;
  readonly completion?: VerificationThreadCompletion;
  readonly objections?: readonly VerificationObjectionJournalEntry[];
};

export type VerificationThreadLedger = {
  readonly threads: Readonly<Record<string, VerificationThreadState>>;
  readonly failureSignal?: VerificationFailureSignal;
};

const STEP = "verification_thread_actions" as const;
const isPosInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isVerdict = (v: unknown): v is VerificationThreadVerdict =>
  v === "skipped" || v === "dismissed" || v === "fixed" || v === "already-resolved";

function parseThreadState(value: unknown): VerificationThreadState | null {
  if (!isRecord(value) || !isVerdict(value.lastVerdict)) return null;
  const completion = parseVerificationThreadCompletion(value.completion);

  const objections: VerificationObjectionJournalEntry[] = [];
  if (Array.isArray(value.objections)) {
    for (const item of value.objections) {
      if (
        !isRecord(item) ||
        (item.decision !== "concede" &&
          item.decision !== "hold" &&
          item.decision !== "not_objection") ||
        !isPosInt(item.commentId) ||
        typeof item.updatedAt !== "string" ||
        !isUsableReviewTimestamp(item.updatedAt)
      ) {
        continue;
      }
      if (
        item.answerCommentId != null &&
        (item.decision === "not_objection" || !isPosInt(item.answerCommentId))
      ) {
        continue;
      }
      objections.push({
        commentId: item.commentId,
        updatedAt: item.updatedAt,
        decision: item.decision,
        ...(isPosInt(item.answerCommentId) ? { answerCommentId: item.answerCommentId } : {}),
      });
    }
  }

  return {
    lastVerdict: value.lastVerdict,
    ...(typeof value.stubCommentId === "number" && Number.isInteger(value.stubCommentId)
      ? { stubCommentId: value.stubCommentId }
      : {}),
    ...(typeof value.lastHeadSha === "string" ? { lastHeadSha: value.lastHeadSha } : {}),
    ...(value.terminal === true ? { terminal: true } : {}),
    ...(completion ? { completion } : {}),
    ...(objections.length > 0 ? { objections } : {}),
  };
}

export function parseVerificationThreadLedger(detail: unknown): VerificationThreadLedger {
  if (!isRecord(detail)) return { threads: {} };
  const fs = detail.failureSignal;
  const failureSignal: VerificationFailureSignal | undefined =
    isRecord(fs) &&
    (fs.surface === "ci_cell" || fs.surface === "stub_line") &&
    typeof fs.headSha === "string" &&
    fs.headSha.length > 0 &&
    typeof fs.commentId === "number" &&
    Number.isInteger(fs.commentId)
      ? { headSha: fs.headSha, commentId: fs.commentId, surface: fs.surface }
      : undefined;

  const threads: Record<string, VerificationThreadState> = {};
  if (isRecord(detail.threads)) {
    for (const [key, value] of Object.entries(detail.threads)) {
      const parsed = parseThreadState(value);
      if (parsed) threads[key] = parsed;
    }
  } else if (Array.isArray(detail.actedThreadIds)) {
    for (const item of detail.actedThreadIds) {
      if (Number.isInteger(item)) threads[String(item)] = { lastVerdict: "skipped" };
    }
  }
  return failureSignal ? { threads, failureSignal } : { threads };
}

export async function loadVerificationThreadLedger(
  pool: Pool,
  params: { readonly resourceKey: string },
): Promise<VerificationThreadLedger> {
  const detail = await createPublishContext(pool, {
    resourceKey: params.resourceKey,
    reviewLens: VERIFICATION_PUBLISH_LENS,
  }).latest(STEP);
  return parseVerificationThreadLedger(detail);
}

export async function saveVerificationThreadLedger(
  pool: Pool,
  params: {
    readonly workItemId: string;
    readonly resourceKey: string;
    readonly ledger: VerificationThreadLedger;
    readonly leaseEpoch: number | null;
  },
) {
  await createPublishContext(pool, {
    workItemId: params.workItemId,
    resourceKey: params.resourceKey,
    reviewLens: VERIFICATION_PUBLISH_LENS,
    step: STEP,
    detail: {
      threads: params.ledger.threads,
      ...(params.ledger.failureSignal ? { failureSignal: params.ledger.failureSignal } : {}),
    },
    leaseEpoch: params.leaseEpoch,
  }).record();
}

export function upsertVerificationThreadState(
  ledger: VerificationThreadLedger,
  rootCommentId: number,
  state: VerificationThreadState,
): VerificationThreadLedger {
  return { ...ledger, threads: { ...ledger.threads, [String(rootCommentId)]: state } };
}

export function upsertVerificationFailureSignal(
  ledger: VerificationThreadLedger,
  failureSignal: VerificationFailureSignal,
): VerificationThreadLedger {
  return { ...ledger, failureSignal };
}

export function clearVerificationFailureSignalFromLedger(
  ledger: VerificationThreadLedger,
): VerificationThreadLedger {
  return { threads: ledger.threads };
}
