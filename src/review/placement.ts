import type { ListPullRequestFilesResult } from "../github/listPullRequestFiles.ts";
import {
  isInlineAnchorPublishError,
  lineResolutionPublishErrorHint,
  type LineResolutionPublishErrorHint,
} from "../github/githubErrors.ts";
import type { PrSurface } from "../github/prSurface.ts";
import type { InlineReviewComment } from "../github/reviewPublish.ts";
import type { LocalPrWorkspace } from "../prWorkspace/localPrWorkspace.ts";
import { resolveInlineAnchorLine, type CachedPrDiffIndex } from "../prWorkspace/reviewDiffIndex.ts";
import { REVIEW_RISK_PATH_PATTERNS } from "../settings/index.ts";
import type { FindingId } from "./findingMarker.ts";
import { compareReviewFindingsBySeverityFileLine } from "./findingPipeline.ts";
import { isInlineSeverity, type ReviewFinding } from "./reviewSchema.ts";
import type { PreflightFileEntry } from "./run/reviewRunSetup.ts";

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
  findings: ReviewFinding[],
  diffIndex: CachedPrDiffIndex | undefined,
): InlinePlacement[] {
  return findings.map((finding) => {
    if (!isInlineSeverity(finding.severity)) {
      return { finding, inlineLine: null, inlinePosted: false };
    }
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
): { placements: TPlacement[]; inlineCommentCapExcluded: number } {
  const posted = placements
    .map((placement, index) => ({ placement, index }))
    .filter(({ placement }) => placement.inlinePosted);

  if (posted.length <= maxInlineComments) {
    return { placements: [...placements], inlineCommentCapExcluded: 0 };
  }

  const keepIndices = new Set(
    posted
      .toSorted((a, b) =>
        compareReviewFindingsBySeverityFileLine(a.placement.finding, b.placement.finding),
      )
      .slice(0, maxInlineComments)
      .map(({ index }) => index),
  );

  let inlineCommentCapExcluded = 0;
  const capped = placements.map((placement, index) => {
    if (!placement.inlinePosted || keepIndices.has(index)) return placement;
    inlineCommentCapExcluded++;
    return { ...placement, inlinePosted: false };
  });

  return { placements: capped, inlineCommentCapExcluded };
}

export function reviewFindingPlacementKey(finding: ReviewFinding): string {
  return `${finding.file}:${finding.startLine}:${finding.endLine}:${finding.severity}:${finding.title}`;
}

type InlinePublishParams<TPlacement extends InlinePlacement> = {
  prSurface: PrSurface;
  renderReviewBody: (anchorDroppedPlacements: readonly InlinePlacement[]) => string;
  event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
  commitId?: string;
  inlinePlacements: readonly TPlacement[];
  renderCommentBody: (placement: TPlacement) => string;
};

export type InlinePublishResult<TPlacement extends InlinePlacement = InlinePlacement> = {
  review?: { id: number; url: string };
  postedPlacements: TPlacement[];
  anchorDroppedPlacements: TPlacement[];
  lineResolutionFallback: boolean;
};

function inlineCommentsFromPlacements<TPlacement extends InlinePlacement>(
  placements: readonly TPlacement[],
  renderCommentBody: (placement: TPlacement) => string,
  commentByPlacement: Map<InlinePlacement, InlineReviewComment>,
): InlineReviewComment[] {
  return placements.flatMap((placement) => {
    if (!placement.inlinePosted || placement.inlineLine == null) return [];
    const cached = commentByPlacement.get(placement);
    if (cached) return [cached];
    const comment = {
      path: placement.finding.file,
      line: placement.inlineLine,
      side: "RIGHT" as const,
      body: renderCommentBody(placement),
    };
    commentByPlacement.set(placement, comment);
    return [comment];
  });
}

function matchesLineResolutionHint(
  placement: InlinePlacement,
  hint: LineResolutionPublishErrorHint,
): boolean {
  if (hint.path != null && placement.finding.file !== hint.path) return false;
  if (hint.line != null && placement.inlineLine !== hint.line) return false;
  return hint.path != null || hint.line != null;
}

function hintedLineResolutionDrop<TPlacement extends InlinePlacement>(
  placements: readonly TPlacement[],
  error: unknown,
): TPlacement[] | undefined {
  const hint = lineResolutionPublishErrorHint(error);
  if (hint != null) {
    const matches = placements.filter((placement) => matchesLineResolutionHint(placement, hint));
    if (matches.length === 1) return matches;
  }
  return undefined;
}

function fallbackLineResolutionDrop<TPlacement extends InlinePlacement>(
  placements: readonly TPlacement[],
  dropOrder: readonly TPlacement[],
): TPlacement[] {
  const active = new Set(placements);
  for (const placement of dropOrder) {
    if (active.has(placement)) return [placement];
  }
  return [];
}

export async function publishInlineReviewComments<TPlacement extends InlinePlacement>(
  params: InlinePublishParams<TPlacement>,
): Promise<InlinePublishResult<TPlacement>> {
  let attemptPlacements = params.inlinePlacements.filter(
    (placement) => placement.inlinePosted && placement.inlineLine != null,
  );
  const anchorDroppedPlacements: TPlacement[] = [];
  const commentByPlacement = new Map<InlinePlacement, InlineReviewComment>();
  const dropOrder = [...attemptPlacements].toSorted((a, b) =>
    compareReviewFindingsBySeverityFileLine(b.finding, a.finding),
  );

  while (attemptPlacements.length > 0) {
    const comments = inlineCommentsFromPlacements(
      attemptPlacements,
      params.renderCommentBody,
      commentByPlacement,
    );
    try {
      const review = await params.prSurface.publishThreadBatch({
        body: params.renderReviewBody(anchorDroppedPlacements),
        event: params.event,
        comments,
        commitId: params.commitId,
      });
      return {
        review: { id: review.reviewId, url: review.reviewUrl },
        postedPlacements: attemptPlacements,
        anchorDroppedPlacements,
        lineResolutionFallback: anchorDroppedPlacements.length > 0,
      };
    } catch (error) {
      if (!isInlineAnchorPublishError(error)) throw error;
      const dropped =
        hintedLineResolutionDrop(attemptPlacements, error) ??
        fallbackLineResolutionDrop(attemptPlacements, dropOrder);
      if (dropped.length === 0) break;
      const droppedSet = new Set(dropped);
      for (const placement of dropped) {
        anchorDroppedPlacements.push({
          ...placement,
          inlinePosted: false,
          inlineLine: placement.inlineLine,
        });
      }
      attemptPlacements = attemptPlacements.filter((placement) => !droppedSet.has(placement));
    }
  }

  return {
    postedPlacements: [],
    anchorDroppedPlacements,
    lineResolutionFallback: anchorDroppedPlacements.length > 0,
  };
}

type ReviewPathRiskCategory = keyof typeof REVIEW_RISK_PATH_PATTERNS;

export type ReviewPathProfile = {
  readonly changedFiles: readonly string[];
  readonly riskCategories: readonly ReviewPathRiskCategory[];
};

export function buildReviewPathProfile(changedFiles: readonly string[]): ReviewPathProfile {
  const found = new Set<ReviewPathRiskCategory>();
  const categories = Object.keys(REVIEW_RISK_PATH_PATTERNS).filter(
    (category): category is ReviewPathRiskCategory =>
      Object.hasOwn(REVIEW_RISK_PATH_PATTERNS, category),
  );
  for (const file of changedFiles) {
    for (const category of categories) {
      if (
        !found.has(category) &&
        REVIEW_RISK_PATH_PATTERNS[category].some((pattern) => pattern.test(file))
      ) {
        found.add(category);
      }
    }
    if (found.size === categories.length) break;
  }
  return {
    changedFiles,
    riskCategories: categories.filter((category) => found.has(category)),
  };
}

export type ReviewPreflightMetadata = {
  readonly files: readonly PreflightFileEntry[];
  readonly truncated: boolean;
  readonly fileCount: number;
  readonly totalChanges: number;
};

export function buildReviewPreflightMetadataFromPullRequestFiles(
  prFiles: ListPullRequestFilesResult,
): ReviewPreflightMetadata {
  const files = prFiles.files.map((file) => ({
    filename: file.filename,
    status: file.status,
    previousFilename: file.previousFilename ?? null,
  }));
  return {
    files,
    truncated: prFiles.truncated,
    fileCount: files.length,
    totalChanges: prFiles.totalChanges,
  };
}

export function buildReviewPreflightMetadataFromWorkspace(
  workspace: LocalPrWorkspace,
): ReviewPreflightMetadata {
  const files = workspace.reader.changedFiles.map((file) => ({
    filename: file.path,
    status: file.status,
    previousFilename: null,
  }));
  return {
    files,
    truncated: workspace.reader.stats.truncated,
    fileCount: workspace.reader.stats.fileCount,
    totalChanges: workspace.reader.stats.totalChanges,
  };
}
