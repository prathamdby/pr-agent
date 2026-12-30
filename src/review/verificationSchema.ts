import * as v from "valibot";
import {
  MAX_VERIFICATION_FINDINGS,
  VERIFICATION_OBJECTION_ANSWER_MAX_CHARS,
  VERIFICATION_SKIP_REASON_MAX_CHARS,
  VERIFICATION_VERDICT_EVIDENCE_MAX_CHARS,
} from "../settings/index.ts";
import type { CommentableRightLineRanges } from "../prWorkspace/reviewDiffIndex.ts";
import { normalizeEvidencePath } from "./evidenceLedger.ts";
import { OVERLAP_WINDOW_LINES } from "./findingLifecycle.ts";
import type { FindingId } from "./findingMarker.ts";
import {
  isUsableReviewTimestamp,
  matchesStructuredDismissCommand,
  type FindingObjection,
} from "./run/reviewPriorFeedback.ts";

const threadRootCommentIdField = v.pipe(
  v.number(),
  v.integer(),
  v.gtValue(0),
  v.description("Root comment id of the inventory thread this verdict answers."),
);
const evidenceField = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(VERIFICATION_VERDICT_EVIDENCE_MAX_CHARS),
  v.description(
    `What in the current code supports this verdict, with file and line. At most ${VERIFICATION_VERDICT_EVIDENCE_MAX_CHARS} characters.`,
  ),
);

const VerificationVerdictSchema = v.variant("verdict", [
  v.object({
    verdict: v.pipe(
      v.literal("fixed"),
      v.description("A commit in this pull request fixes the finding."),
    ),
    threadRootCommentId: threadRootCommentIdField,
    commitSha: v.pipe(
      v.string(),
      v.regex(/^[0-9a-f]{40}$/),
      v.description(
        "Exact 40-character lowercase hex sha of the fixing commit, exactly as reported.",
      ),
    ),
    evidence: evidenceField,
  }),
  v.object({
    verdict: v.pipe(
      v.literal("already-resolved"),
      v.description("Disabled: autonomous already-resolved closure is not permitted."),
    ),
    threadRootCommentId: threadRootCommentIdField,
    evidence: evidenceField,
  }),
  v.object({
    verdict: v.pipe(
      v.literal("skipped"),
      v.description("The finding still applies or cannot be settled from the code available."),
    ),
    threadRootCommentId: threadRootCommentIdField,
    reason: v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(VERIFICATION_SKIP_REASON_MAX_CHARS),
      v.description(
        `Why the finding was left open. At most ${VERIFICATION_SKIP_REASON_MAX_CHARS} characters.`,
      ),
    ),
  }),
  v.object({
    verdict: v.pipe(
      v.literal("dismissed"),
      v.description(
        "An authorized maintainer decided the finding does not need a fix. Only valid for threads that record that decision.",
      ),
    ),
    threadRootCommentId: threadRootCommentIdField,
    evidence: evidenceField,
  }),
]);

const objectionCommentIdField = v.pipe(v.number(), v.integer(), v.gtValue(0));
const objectionUpdatedAtField = v.pipe(
  v.string(),
  v.check((value) => isUsableReviewTimestamp(value), "updatedAt must be a UTC timestamp"),
);
const objectionAnswerBodyField = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(VERIFICATION_OBJECTION_ANSWER_MAX_CHARS),
);

const ObjectionDecisionSchema = v.variant("decision", [
  v.object({
    decision: v.literal("concede"),
    commentId: objectionCommentIdField,
    updatedAt: objectionUpdatedAtField,
    body: objectionAnswerBodyField,
  }),
  v.object({
    decision: v.literal("hold"),
    commentId: objectionCommentIdField,
    updatedAt: objectionUpdatedAtField,
    body: objectionAnswerBodyField,
  }),
  v.object({
    decision: v.literal("not_objection"),
    commentId: objectionCommentIdField,
    updatedAt: objectionUpdatedAtField,
    reason: v.pipe(v.string(), v.minLength(1), v.maxLength(VERIFICATION_SKIP_REASON_MAX_CHARS)),
  }),
]);

export const VerificationPayloadSchema = v.object({
  verdicts: v.pipe(
    v.array(VerificationVerdictSchema),
    v.minLength(1),
    v.maxLength(MAX_VERIFICATION_FINDINGS),
    v.description("One verdict for every inventory thread."),
  ),
  objectionDecisions: v.optional(v.array(ObjectionDecisionSchema), []),
});

export type VerificationVerdict = v.InferOutput<typeof VerificationVerdictSchema>;
export type VerificationObjectionDecision = v.InferOutput<typeof ObjectionDecisionSchema>;
type ParsedVerificationPayload = v.InferOutput<typeof VerificationPayloadSchema>;
export type VerificationPayload = Omit<ParsedVerificationPayload, "objectionDecisions"> & {
  readonly objectionDecisions?: ParsedVerificationPayload["objectionDecisions"];
};

export type CommitFileDiffMetadata = {
  readonly path: string;
  readonly previousPath?: string | null;
  readonly hunks?: CommentableRightLineRanges;
};

export type CommitDiffMetadata = {
  readonly files: readonly CommitFileDiffMetadata[];
  readonly complete?: boolean;
};

export type VerificationInventoryItem = {
  readonly threadRootCommentId: number;
  readonly findingId?: FindingId;
  readonly path?: string;
  readonly line?: number;
  readonly hasAuthorizedMaintainerDecision: boolean;
  readonly objections?: readonly FindingObjection[];
};

const OBJECTION_MENTION = /(^|\s)@[A-Za-z0-9]/;
const EXACT_FULL_SHA_RE = /^[0-9a-f]{40}$/;

export type VerificationValidationInput = {
  readonly payload: VerificationPayload;
  readonly inventory: readonly VerificationInventoryItem[];
  readonly pushedShas: readonly string[];
  readonly commitDiffsBySha?: ReadonlyMap<string, CommitDiffMetadata>;
  readonly findingHunkWindowLines?: number;
};

function formatPayloadValidationError(title: string, issues: readonly string[]): string {
  return [title, ...issues.map((issue) => `- ${issue}`)].join("\n");
}

export function formatVerificationValidationError(issues: readonly string[]) {
  return formatPayloadValidationError("VerificationPayload validation failed:", issues);
}

export function validateVerificationVerdicts(params: VerificationValidationInput): string[] {
  const issues: string[] = [];
  const inventoryById = new Map(params.inventory.map((item) => [item.threadRootCommentId, item]));
  const verdictById = new Map<number, VerificationVerdict>();
  const pushed = new Set(
    params.pushedShas.map((sha) => sha.toLowerCase()).filter((sha) => EXACT_FULL_SHA_RE.test(sha)),
  );
  const hunkWindow = params.findingHunkWindowLines ?? OVERLAP_WINDOW_LINES;

  for (const verdict of params.payload.verdicts) {
    const item = inventoryById.get(verdict.threadRootCommentId);
    if (!item) {
      issues.push(
        `threadRootCommentId ${verdict.threadRootCommentId} is not in the verification inventory`,
      );
      continue;
    }
    if (verdictById.has(verdict.threadRootCommentId)) {
      issues.push(`threadRootCommentId ${verdict.threadRootCommentId} has more than one verdict`);
    }
    verdictById.set(verdict.threadRootCommentId, verdict);
    if (verdict.verdict === "already-resolved") {
      issues.push(
        `already-resolved verdict for ${verdict.threadRootCommentId} is disabled; cite a pushed commit with fixed or use skipped/dismissed`,
      );
    }
    if (verdict.verdict === "fixed") {
      const normalizedSha = verdict.commitSha.toLowerCase();
      if (!EXACT_FULL_SHA_RE.test(normalizedSha) || !pushed.has(normalizedSha)) {
        issues.push(
          `fixed verdict for ${verdict.threadRootCommentId} references an unknown commit; cite an exact 40-char pushed commit SHA from the request`,
        );
      } else if (params.commitDiffsBySha != null && item.path != null) {
        const diffMeta = params.commitDiffsBySha.get(normalizedSha);
        const targetPath = normalizeEvidencePath(item.path);
        if (diffMeta == null) {
          issues.push(
            `fixed verdict for ${verdict.threadRootCommentId} has no diff metadata for commit ${normalizedSha}`,
          );
        } else if (diffMeta.complete === false) {
          issues.push(
            `fixed verdict for ${verdict.threadRootCommentId} cites commit ${normalizedSha} whose diff metadata is incomplete`,
          );
        } else {
          const matchingFile = diffMeta.files.find(
            (file) =>
              normalizeEvidencePath(file.path) === targetPath ||
              (file.previousPath != null &&
                normalizeEvidencePath(file.previousPath) === targetPath),
          );
          if (matchingFile == null) {
            issues.push(
              `fixed verdict for ${verdict.threadRootCommentId} cites commit ${normalizedSha} which does not modify ${targetPath}`,
            );
          } else if (item.line != null && item.line > 0) {
            if (matchingFile.hunks == null || matchingFile.hunks.length === 0) {
              issues.push(
                `fixed verdict for ${verdict.threadRootCommentId} cites commit ${normalizedSha} which has no patch hunk for ${targetPath}`,
              );
            } else {
              const minLine = Math.max(1, item.line - hunkWindow);
              const maxLine = item.line + hunkWindow;
              const intersects = matchingFile.hunks.some(
                ([hunkStart, hunkEnd]) => hunkStart <= maxLine && hunkEnd >= minLine,
              );
              if (!intersects) {
                issues.push(
                  `fixed verdict for ${verdict.threadRootCommentId} cites commit ${normalizedSha} which does not modify the anchored hunk around ${targetPath}:${item.line}`,
                );
              }
            }
          }
        }
      }
    }
    if (verdict.verdict === "dismissed" && !item.hasAuthorizedMaintainerDecision) {
      issues.push(
        `dismissed verdict for ${verdict.threadRootCommentId} requires an explicit authorized /dismiss decision`,
      );
    }
  }

  for (const item of params.inventory) {
    if (!verdictById.has(item.threadRootCommentId)) {
      issues.push(`threadRootCommentId ${item.threadRootCommentId} is missing a verdict`);
    }
  }

  const decisions = params.payload.objectionDecisions ?? [];
  const decisionCounts = new Map<number, number>();
  for (const decision of decisions) {
    decisionCounts.set(decision.commentId, (decisionCounts.get(decision.commentId) ?? 0) + 1);
  }
  const reportedDuplicates = new Set<number>();
  const presented = new Map<
    number,
    { readonly item: VerificationInventoryItem; readonly objection: FindingObjection }
  >();
  for (const item of params.inventory) {
    for (const objection of item.objections ?? []) {
      presented.set(objection.commentId, { item, objection });
    }
  }
  for (const decision of decisions) {
    const match = presented.get(decision.commentId);
    if (match == null) {
      issues.push(`objection ${decision.commentId} is not in the verification inventory`);
      continue;
    }
    if (
      (decisionCounts.get(decision.commentId) ?? 0) > 1 &&
      !reportedDuplicates.has(decision.commentId)
    ) {
      reportedDuplicates.add(decision.commentId);
      issues.push(`objection ${decision.commentId} has more than one decision`);
    }
    if (decision.updatedAt !== match.objection.updatedAt) {
      issues.push(`objection ${decision.commentId} updatedAt does not match the candidate`);
    }
    const verdict = verdictById.get(match.item.threadRootCommentId);
    if (verdict == null) continue;
    if (decision.decision === "hold" && verdict.verdict !== "skipped") {
      issues.push(`hold for ${decision.commentId} requires a skipped verdict`);
    }
    if (
      decision.decision === "concede" &&
      verdict.verdict !== "dismissed" &&
      verdict.verdict !== "fixed"
    ) {
      issues.push(`concede for ${decision.commentId} requires a dismissed or fixed verdict`);
    }
    if (
      decision.decision === "concede" &&
      verdict.verdict === "dismissed" &&
      (!match.objection.authorized ||
        !match.item.hasAuthorizedMaintainerDecision ||
        !matchesStructuredDismissCommand(match.objection.body, match.item.findingId))
    ) {
      issues.push(
        `concede for ${decision.commentId} cannot dismiss without that candidate's explicit authorized /dismiss decision`,
      );
    }
    if (decision.decision !== "not_objection" && OBJECTION_MENTION.test(decision.body)) {
      issues.push(`objection ${decision.commentId} addresses the author by handle`);
    }
  }
  for (const [commentId] of presented) {
    if ((decisionCounts.get(commentId) ?? 0) === 0) {
      issues.push(`objection ${commentId} is missing a decision`);
    }
  }

  return issues;
}
