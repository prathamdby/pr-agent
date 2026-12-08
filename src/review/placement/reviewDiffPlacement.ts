import type { ReviewFinding } from "../reviewSchema.ts";
import type { FindingId } from "../findingIdentity/findingMarker.ts";
import { compareReviewFindingsBySeverityFileLine } from "../findings/reviewFindingSort.ts";
import {
  resolveInlineAnchorLine,
  type CachedPrDiffIndex,
} from "../../prWorkspace/reviewDiffIndex.ts";

export type InlinePlacement = {
  readonly finding: ReviewFinding;
  readonly inlineLine: number | null;
  readonly inlinePosted: boolean;
  readonly inlineCommentUrl?: string;
};

export type IdentifiedInlinePlacement = InlinePlacement & {
  readonly findingId: FindingId;
  readonly reopens?: FindingId;
  readonly relatedLinks?: readonly string[];
};

export function planInlinePlacements(
  findings: readonly ReviewFinding[],
  diffIndex: CachedPrDiffIndex | undefined,
) {
  return findings.map((finding) => {
    const inlineLine = resolveInlineAnchorLine(
      diffIndex,
      finding.file,
      finding.startLine,
      finding.endLine,
    );
    return { finding, inlineLine, inlinePosted: inlineLine != null };
  });
}

export function applyInlineCommentCap<TPlacement extends InlinePlacement>(
  placements: readonly TPlacement[],
  maxInlineComments: number,
) {
  const budget = Number.isSafeInteger(maxInlineComments) ? maxInlineComments : 0;
  const candidates = placements.flatMap(({ finding, inlinePosted }, index) =>
    inlinePosted ? [{ finding, index }] : [],
  );
  candidates.sort((a, b) => compareReviewFindingsBySeverityFileLine(a.finding, b.finding));

  const kept = new Set<number>();
  const keys = new Set<string>();
  for (const { finding, index } of candidates) {
    if (kept.size >= budget) break;
    const key = reviewFindingPlacementKey(finding);
    if (keys.has(key)) continue;
    keys.add(key);
    kept.add(index);
  }
  return {
    placements: placements.map((placement, index) =>
      placement.inlinePosted && !kept.has(index)
        ? { ...placement, inlinePosted: false }
        : placement,
    ),
    inlineCommentCapExcluded: candidates.length - kept.size,
  };
}

export function reviewFindingPlacementKey(finding: ReviewFinding) {
  return `${finding.file}:${finding.startLine}:${finding.endLine}:${finding.severity}:${finding.title}`;
}
