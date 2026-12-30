import type { CheckoutCoverage } from "../prWorkspace/repositoryReader.ts";
import type {
  CachedPrDiffIndex,
  CommentableRightLineRanges,
} from "../prWorkspace/reviewDiffIndex.ts";
import { redactOutboundSecrets } from "../security/redact.ts";
import {
  MAX_INLINE_REVIEW_COMMENTS,
  REVIEW_ANCHOR_MENU_MAX_RANGES_PER_FILE,
  REVIEW_SEVERITY_RANK,
} from "../settings/index.ts";
import { assertFindingsHaveEvidence, type EvidenceLedger } from "./evidenceLedger.ts";
import { derivedFindingId, mintFindingId } from "./findingMarker.ts";
import {
  applyInlineCommentCap,
  planInlinePlacements,
  reviewFindingPlacementKey,
  type IdentifiedInlinePlacement,
  type InlinePlacement,
} from "./placement.ts";
import {
  isInlineSeverity,
  REVIEW_GATE_PROSE_FIELDS,
  type ReviewFinding,
  type ReviewPayload,
} from "./reviewSchema.ts";

export function compareReviewFindingsBySeverityFileLine(
  a: ReviewFinding,
  b: ReviewFinding,
): number {
  const bySeverity = REVIEW_SEVERITY_RANK[a.severity] - REVIEW_SEVERITY_RANK[b.severity];
  if (bySeverity !== 0) return bySeverity;
  const byFile = a.file.localeCompare(b.file);
  if (byFile !== 0) return byFile;
  return a.startLine - b.startLine;
}

export function redactReviewText(text: string): string {
  return redactOutboundSecrets(text);
}

export function redactReviewPayloadSecrets(payload: ReviewPayload): ReviewPayload {
  return {
    ...payload,
    followUps: payload.followUps.map((item) => redactReviewText(item)),
    mergeability: redactReviewText(payload.mergeability),
    blastRadius: redactReviewText(payload.blastRadius),
    findings: payload.findings.map((finding) => ({
      ...finding,
      title: redactReviewText(finding.title),
      detail: redactReviewText(finding.detail),
      fixPrompt: redactReviewText(finding.fixPrompt),
      suggestedCode:
        finding.suggestedCode == null
          ? finding.suggestedCode
          : redactReviewText(finding.suggestedCode),
      ...(finding.severityRationale == null
        ? {}
        : { severityRationale: redactReviewText(finding.severityRationale) }),
    })),
  };
}

const INTERNAL_FAILURE_PHRASING: RegExp[] = [
  /\bstructured publish\b.*\bfailed\b/is,
  /\b\d+\/\d+ attempt\(s\)\b/i,
  /\bcheck server logs\b/i,
  /\btooling budget\b.*\b(exhausted|exceeded)\b/i,
  /\bBEGIN_SHARED_METHODOLOGY\b/,
  /\bSingle-pass review contract\b/i,
];

function containsInternalFailurePhrasing(text: string): boolean {
  return INTERNAL_FAILURE_PHRASING.some((pattern) => pattern.test(text));
}

const GATE_PLAIN_TEXT_FORBIDDEN = /[`|<>]/;

function validateGateProseField(
  field: (typeof REVIEW_GATE_PROSE_FIELDS)[number],
  value: string,
): string | null {
  if (value.trim().length === 0) return `${field} must be one non-empty line`;
  if (value.includes("\n") || value.includes("\r")) return `${field} must be a single line`;
  if (GATE_PLAIN_TEXT_FORBIDDEN.test(value)) {
    return `${field} must be plain text without markdown, HTML, pipes, or backticks`;
  }
  if (containsInternalFailurePhrasing(value)) {
    return `${field} contains banned public-output phrasing`;
  }
  return null;
}

export type AnchorFailure = {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly index: number;
  readonly suggestedRanges?: CommentableRightLineRanges;
};

export type ReviewPayloadValidationResult =
  | { readonly ok: true; readonly placements: readonly InlinePlacement[] }
  | {
      readonly ok: false;
      readonly message: string;
      readonly anchorFailures: readonly AnchorFailure[];
    };

function formatSuggestedRanges(ranges: CommentableRightLineRanges): string {
  const shown = ranges.slice(0, REVIEW_ANCHOR_MENU_MAX_RANGES_PER_FILE);
  const suffix =
    ranges.length > REVIEW_ANCHOR_MENU_MAX_RANGES_PER_FILE
      ? ` …${ranges.length - REVIEW_ANCHOR_MENU_MAX_RANGES_PER_FILE} more ranges`
      : "";
  return `${shown.map(([start, end]) => (start === end ? `${start}` : `${start}-${end}`)).join(", ")}${suffix}`;
}

function validatePlacementAnchor(
  placement: InlinePlacement,
  index: number,
  diffIndex: CachedPrDiffIndex | undefined,
  enforceInlineAnchorValidation: boolean,
): AnchorFailure | null {
  if (!enforceInlineAnchorValidation) return null;
  if (!isInlineSeverity(placement.finding.severity)) return null;
  if (placement.inlineLine != null) return null;
  if (!diffIndex) return null;
  const { finding } = placement;
  const entry = diffIndex.files.get(finding.file);
  if (!entry) {
    if (diffIndex.truncated) return null;
    if (diffIndex.listPullRequestFilesIngested && diffIndex.files.size === 0) return null;
    return {
      file: finding.file,
      startLine: finding.startLine,
      endLine: finding.endLine,
      index,
    };
  }
  if (entry.patchOmitted || entry.commentableRightLineRanges.length === 0) return null;
  return {
    file: finding.file,
    startLine: finding.startLine,
    endLine: finding.endLine,
    index,
    suggestedRanges: entry.commentableRightLineRanges,
  };
}

function formatAnchorFailureRepairMessage(failures: readonly AnchorFailure[]): string {
  const lines = ["Inline anchor validation failed for the following findings:"];
  for (const failure of failures) {
    lines.push(
      `- findings[${failure.index}] ${failure.file}:${failure.startLine}-${failure.endLine} has no commentable anchor on the PR diff`,
    );
    if (failure.suggestedRanges && failure.suggestedRanges.length > 0) {
      lines.push(
        `  Commentable RIGHT-side lines for ${failure.file}: ${formatSuggestedRanges(failure.suggestedRanges)}`,
      );
    }
  }
  lines.push("Fix all listed findings and call publish_summary again with corrected findings.");
  return lines.join("\n");
}

export function validateReviewPayload(params: {
  payload: ReviewPayload;
  cachedDiffIndex?: CachedPrDiffIndex;
  enforceInlineAnchorValidation?: boolean;
}): ReviewPayloadValidationResult {
  for (const [index, item] of params.payload.followUps.entries()) {
    if (containsInternalFailurePhrasing(item)) {
      return {
        ok: false,
        message: `followUps[${index}] contains banned public-output phrasing`,
        anchorFailures: [],
      };
    }
  }

  for (const field of REVIEW_GATE_PROSE_FIELDS) {
    const gateError = validateGateProseField(field, params.payload[field]);
    if (gateError) return { ok: false, message: gateError, anchorFailures: [] };
  }

  const enforceInlineAnchorValidation = params.enforceInlineAnchorValidation ?? true;
  const placements = planInlinePlacements(params.payload.findings, params.cachedDiffIndex);
  const anchorFailures: AnchorFailure[] = [];
  for (const [index, placement] of placements.entries()) {
    const anchorError = validatePlacementAnchor(
      placement,
      index,
      params.cachedDiffIndex,
      enforceInlineAnchorValidation,
    );
    if (anchorError) anchorFailures.push(anchorError);
  }

  if (anchorFailures.length > 0) {
    return {
      ok: false,
      message: formatAnchorFailureRepairMessage(anchorFailures),
      anchorFailures,
    };
  }

  return { ok: true, placements };
}

export type PreparedReviewPayload = {
  readonly payload: ReviewPayload;
  readonly placements: readonly InlinePlacement[];
};

export type PreparedFindingTargets = {
  readonly planned: readonly IdentifiedInlinePlacement[];
  readonly placements: readonly IdentifiedInlinePlacement[];
  readonly inline: readonly IdentifiedInlinePlacement[];
  readonly summaryOnly: readonly IdentifiedInlinePlacement[];
  readonly dropped: {
    readonly inlineCommentCapExcluded: number;
    readonly anchorUnresolved: number;
  };
};

export function prepareReviewPayloadForPublish(params: {
  payload: ReviewPayload;
  reviewMinConfidence?: number;
  severityFloor?: number;
  cachedDiffIndex?: CachedPrDiffIndex;
  enforceInlineAnchorValidation?: boolean;
  evidenceLedger?: EvidenceLedger;
  headSha?: string;
  checkoutCoverage?: CheckoutCoverage;
  isPathInCheckout?: (path: string) => boolean;
}):
  | { ok: true; prepared: PreparedReviewPayload }
  | { ok: false; error: string; anchorFailures: readonly AnchorFailure[] } {
  const minConfidence = params.reviewMinConfidence ?? 1;
  const filtered = params.payload.findings.filter(
    (finding) =>
      (finding.confidence == null || finding.confidence >= minConfidence) &&
      (params.severityFloor == null ||
        REVIEW_SEVERITY_RANK[finding.severity] <= params.severityFloor),
  );
  if (params.evidenceLedger != null && params.headSha != null) {
    const checked = assertFindingsHaveEvidence(filtered, params.evidenceLedger, params.headSha, {
      checkoutCoverage: params.checkoutCoverage,
      isPathInCheckout: params.isPathInCheckout,
    });
    if (checked.rejected.length > 0) {
      const details = checked.rejected
        .map(
          (entry) =>
            `${entry.finding.file}:${entry.finding.startLine}-${entry.finding.endLine} (${entry.reasonCode})`,
        )
        .join(", ");
      return {
        ok: false,
        error: `Evidence validation failed for ${checked.rejected.length} finding(s): ${details}`,
        anchorFailures: [],
      };
    }
  }
  const candidate = { ...params.payload, findings: filtered };

  const validation = validateReviewPayload({
    payload: candidate,
    cachedDiffIndex: params.cachedDiffIndex,
    enforceInlineAnchorValidation: params.enforceInlineAnchorValidation,
  });
  if (!validation.ok) {
    return { ok: false, error: validation.message, anchorFailures: validation.anchorFailures };
  }

  const payload = redactReviewPayloadSecrets(candidate);
  const placements = validation.placements.map((placement, index) => ({
    ...placement,
    finding: payload.findings[index] ?? placement.finding,
  }));
  return { ok: true, prepared: { payload, placements } };
}

export type PlacementIdentity = Pick<
  IdentifiedInlinePlacement,
  "findingId" | "reopens" | "relatedLinks"
>;

export function prepareFindingsForPublish(params: {
  payload: ReviewPayload;
  cachedDiffIndex?: CachedPrDiffIndex;
  inlinePlacements?: readonly InlinePlacement[];
  identify?: (placement: InlinePlacement) => PlacementIdentity | undefined;
  maxInlineComments?: number;
  findingIdScope?: readonly string[];
}): PreparedFindingTargets {
  const plannedPlacements =
    params.inlinePlacements == null
      ? planInlinePlacements(params.payload.findings, params.cachedDiffIndex)
      : [...params.inlinePlacements];
  const occurrences = new Map<string, number>();
  const planned = plannedPlacements.map((placement): IdentifiedInlinePlacement => {
    const placementKey = reviewFindingPlacementKey(placement.finding);
    const occurrence = occurrences.get(placementKey) ?? 0;
    occurrences.set(placementKey, occurrence + 1);
    const identity = params.identify?.(placement);
    if (identity != null) return { ...placement, ...identity };
    if (params.findingIdScope == null) return { ...placement, findingId: mintFindingId() };
    return {
      ...placement,
      findingId: derivedFindingId([...params.findingIdScope, placementKey, String(occurrence)]),
    };
  });
  const inlineCap = applyInlineCommentCap(
    planned,
    params.maxInlineComments ?? MAX_INLINE_REVIEW_COMMENTS,
  );
  const placements = inlineCap.placements;

  return {
    planned,
    placements,
    inline: placements.filter((placement) => placement.inlinePosted),
    summaryOnly: placements.filter((placement) => !placement.inlinePosted),
    dropped: {
      inlineCommentCapExcluded: inlineCap.inlineCommentCapExcluded,
      anchorUnresolved: placements.filter(
        (placement) => isInlineSeverity(placement.finding.severity) && placement.inlineLine == null,
      ).length,
    },
  };
}
