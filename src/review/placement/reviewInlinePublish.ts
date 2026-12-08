import type { PrSurface } from "../../github/prSurface.ts";
import type { InlinePlacement } from "./reviewDiffPlacement.ts";
import {
  isInlineAnchorPublishError,
  lineResolutionPublishErrorHint,
  type LineResolutionPublishErrorHint,
} from "../../github/reviewErrors.ts";
import { compareReviewFindingsBySeverityFileLine } from "../findings/reviewFindingSort.ts";
import type { InlineReviewComment } from "../../github/reviewPublish.ts";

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

type AttemptedPlacement<TPlacement extends InlinePlacement> = TPlacement & {
  readonly inlineLine: number;
};

function attemptablePlacements<TPlacement extends InlinePlacement>(
  placements: readonly TPlacement[],
) {
  return placements.filter(
    (placement): placement is AttemptedPlacement<TPlacement> =>
      placement.inlinePosted && placement.inlineLine != null,
  );
}

function inlineCommentsFromPlacements<TPlacement extends InlinePlacement>(
  placements: readonly AttemptedPlacement<TPlacement>[],
  renderCommentBody: (placement: TPlacement) => string,
  commentByPlacement: Map<InlinePlacement, InlineReviewComment>,
) {
  const comments: InlineReviewComment[] = [];
  for (const placement of placements) {
    const cached = commentByPlacement.get(placement);
    if (cached) {
      comments.push(cached);
      continue;
    }
    const comment = {
      path: placement.finding.file,
      line: placement.inlineLine,
      side: "RIGHT" as const,
      body: renderCommentBody(placement),
    };
    commentByPlacement.set(placement, comment);
    comments.push(comment);
  }
  return comments;
}

function matchesLineResolutionHint(
  placement: InlinePlacement,
  hint: LineResolutionPublishErrorHint,
) {
  const namesSomething = hint.path != null || hint.line != null;
  const pathMatches = hint.path == null || placement.finding.file === hint.path;
  const lineMatches = hint.line == null || placement.inlineLine === hint.line;
  return namesSomething && pathMatches && lineMatches;
}

function hintedLineResolutionDrop<TPlacement extends InlinePlacement>(
  placements: readonly TPlacement[],
  error: unknown,
) {
  const hint = lineResolutionPublishErrorHint(error);
  if (hint == null) return undefined;
  const matches = placements.filter((placement) => matchesLineResolutionHint(placement, hint));
  return matches.length === 1 ? matches : undefined;
}

function leastImportantLine<TPlacement extends InlinePlacement>(placements: readonly TPlacement[]) {
  const [least] = placements.toSorted((a, b) =>
    compareReviewFindingsBySeverityFileLine(b.finding, a.finding),
  );
  return least == null ? [] : [least];
}

export async function publishInlineReviewComments<TPlacement extends InlinePlacement>(
  params: InlinePublishParams<TPlacement>,
) {
  let attemptPlacements = attemptablePlacements(params.inlinePlacements);
  const anchorDroppedPlacements: TPlacement[] = [];
  const commentByPlacement = new Map<InlinePlacement, InlineReviewComment>();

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
      return ((
        pinnedReturn: InlinePublishResult<TPlacement> | Promise<InlinePublishResult<TPlacement>>,
      ) => pinnedReturn)({
        review: { id: review.reviewId, url: review.reviewUrl },
        postedPlacements: attemptPlacements,
        anchorDroppedPlacements,
        lineResolutionFallback: anchorDroppedPlacements.length > 0,
      });
    } catch (error) {
      if (!isInlineAnchorPublishError(error)) {
        throw error;
      }
      const hintedDrop = hintedLineResolutionDrop(attemptPlacements, error);
      const dropped = hintedDrop ?? leastImportantLine(attemptPlacements);
      const droppedSet = new Set(dropped);
      for (const placement of dropped) {
        anchorDroppedPlacements.push({ ...placement, inlinePosted: false });
      }
      attemptPlacements = attemptPlacements.filter((placement) => !droppedSet.has(placement));
    }
  }

  return ((
    pinnedReturn: InlinePublishResult<TPlacement> | Promise<InlinePublishResult<TPlacement>>,
  ) => pinnedReturn)({
    postedPlacements: [],
    anchorDroppedPlacements,
    lineResolutionFallback: anchorDroppedPlacements.length > 0,
  });
}
