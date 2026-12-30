import { legacyFindingId } from "../src/review/findingMarker.ts";
import { makeReviewPayload } from "./helpers/reviewPayloadFactory.ts";
import { describe, expect, it } from "vitest";
import { publishSummaryForTest } from "./helpers/reviewPublishTestHelpers.ts";
import { createFindingLedger } from "../src/review/orchestrator/orchestratorTypes.ts";
import { createFakePrSurface } from "./helpers/fakePrSurface.ts";
import { makeTestConfig } from "./helpers/config.ts";
import { REVIEW_SUMMARY_SENTINEL } from "../src/review/reviewSchema.ts";
import type { ReviewFinding } from "../src/review/reviewSchema.ts";
import type { InlinePlacement } from "../src/review/placement.ts";
import type { PrReviewComment } from "../src/github/prSurface.ts";

function reviewComment(c: {
  path: string;
  line: number;
  id: number;
  url: string;
  pullRequestReviewId?: number | null;
  inReplyToId?: number | null;
  authorLogin?: string;
  userId?: number | null;
  authorType?: string;
}): PrReviewComment {
  const authorLogin = c.authorLogin ?? "pr-agent[bot]";
  const isBot = authorLogin === "pr-agent[bot]";
  return {
    id: c.id,
    inReplyToId: c.inReplyToId ?? null,
    pullRequestReviewId: c.pullRequestReviewId === undefined ? 1 : c.pullRequestReviewId,
    userId: c.userId !== undefined ? c.userId : isBot ? 999 : 42,
    body: "",
    path: c.path,
    line: c.line,
    originalLine: c.line,
    htmlUrl: c.url,
    authorLogin,
    authorType: c.authorType !== undefined ? c.authorType : isBot ? "Bot" : "User",
  };
}

function finding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    severity: "P1",
    file: "src/x.ts",
    startLine: 4,
    endLine: 4,
    title: "Bug",
    detail: "Bad logic.",
    fixPrompt: "Fix it.",
    ...overrides,
  };
}

function placement(
  f: ReviewFinding,
  opts: { inlinePosted?: boolean; inlineLine?: number | null } = {},
): InlinePlacement {
  const inlinePosted = opts.inlinePosted ?? true;
  return {
    finding: f,
    inlineLine: inlinePosted ? (opts.inlineLine ?? f.startLine) : null,
    inlinePosted,
  };
}

describe("published inline comment links", () => {
  it("attaches html_url for matching path and posted line", async () => {
    const f = finding();
    const placements = [placement(f)];
    const comments = [
      {
        path: "src/x.ts",
        line: 4,
        id: 99,
        url: "https://github.com/acme/widgets/pull/42#discussion_r99",
      },
    ];
    const { surface, controls } = createFakePrSurface({
      owner: "acme",
      repo: "widgets",
      prNumber: 42,
    });
    controls.setReviewComments(comments.map(reviewComment));
    await publishSummaryForTest({
      cfg: makeTestConfig(),
      ctx: {
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        headSha: "abc",
        hasDescriptionReviewMap: false,
      },
      prSurface: surface,
      payload: makeReviewPayload({ findings: placements.map((p) => p.finding) }),
      ledger: createFindingLedger({
        accepted: placements.map((p) => ({
          kind: "posted",
          source: "review",
          placement: p,
          findingId: legacyFindingId(p.finding.title),
          reviewId: 1,
        })),
      }),
    });
    const body = controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body;
    expect(body).toContain("https://github.com/acme/widgets/pull/42#discussion_r99");
  });

  it("pairs multiple comments at the same anchor in placement order", async () => {
    const first = finding({ title: "First" });
    const second = finding({ title: "Second" });
    const placements = [placement(first), placement(second)];
    const comments = [
      {
        path: "src/x.ts",
        line: 4,
        id: 10,
        url: "https://github.com/acme/widgets/pull/42#discussion_r10",
      },
      {
        path: "src/x.ts",
        line: 4,
        id: 20,
        url: "https://github.com/acme/widgets/pull/42#discussion_r20",
      },
    ];
    const { surface, controls } = createFakePrSurface({
      owner: "acme",
      repo: "widgets",
      prNumber: 42,
    });
    controls.setReviewComments(comments.map(reviewComment));
    await publishSummaryForTest({
      cfg: makeTestConfig(),
      ctx: {
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        headSha: "abc",
        hasDescriptionReviewMap: false,
      },
      prSurface: surface,
      payload: makeReviewPayload({ findings: placements.map((p) => p.finding) }),
      ledger: createFindingLedger({
        accepted: placements.map((p) => ({
          kind: "posted",
          source: "review",
          placement: p,
          findingId: legacyFindingId(p.finding.title),
          reviewId: 1,
        })),
      }),
    });
    const body = controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body;
    expect(body).toContain("discussion_r10");
    expect(body).toContain("discussion_r20");
    expect(body?.indexOf("discussion_r10")).toBeLessThan(body?.indexOf("discussion_r20") ?? -1);
  });

  it("leaves summary-only placements unchanged", async () => {
    const f = finding({ file: "README.md", startLine: 1, endLine: 1 });
    const placements = [placement(f, { inlinePosted: false })];
    const comments = [
      {
        path: "README.md",
        line: 1,
        id: 1,
        url: "https://github.com/acme/widgets/pull/42#discussion_r1",
      },
    ];
    const { surface, controls } = createFakePrSurface({
      owner: "acme",
      repo: "widgets",
      prNumber: 42,
    });
    controls.setReviewComments(comments.map(reviewComment));
    await publishSummaryForTest({
      cfg: makeTestConfig(),
      ctx: {
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        headSha: "abc",
        hasDescriptionReviewMap: false,
      },
      prSurface: surface,
      payload: makeReviewPayload({ findings: placements.map((p) => p.finding) }),
      ledger: createFindingLedger({
        accepted: placements.map((p) => ({
          kind: "posted",
          source: "review",
          placement: p,
          findingId: legacyFindingId(p.finding.title),
          reviewId: 1,
        })),
      }),
    });
    const body = controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body;
    expect(body).not.toContain("discussion_r1");
  });

  it("links only bot root comments from the placement's own review", async () => {
    const f = finding();
    const placements = [placement(f)];
    const comments = [
      {
        path: "src/x.ts",
        line: 4,
        id: 10,
        url: "https://github.com/acme/widgets/pull/42#discussion_r10",
        authorLogin: "human-reviewer",
      },
      {
        path: "src/x.ts",
        line: 4,
        id: 11,
        url: "https://github.com/acme/widgets/pull/42#discussion_r11",
        inReplyToId: 10,
      },
      {
        path: "src/x.ts",
        line: 4,
        id: 12,
        url: "https://github.com/acme/widgets/pull/42#discussion_r12",
        pullRequestReviewId: 2,
      },
      {
        path: "src/x.ts",
        line: 4,
        id: 13,
        url: "https://github.com/acme/widgets/pull/42#discussion_r13",
      },
    ];
    const { surface, controls } = createFakePrSurface({
      owner: "acme",
      repo: "widgets",
      prNumber: 42,
    });
    controls.setReviewComments(comments.map(reviewComment));
    await publishSummaryForTest({
      cfg: makeTestConfig(),
      ctx: {
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        headSha: "abc",
        hasDescriptionReviewMap: false,
      },
      prSurface: surface,
      payload: makeReviewPayload({ findings: placements.map((p) => p.finding) }),
      ledger: createFindingLedger({
        accepted: placements.map((p) => ({
          kind: "posted",
          source: "review",
          placement: p,
          findingId: legacyFindingId(p.finding.title),
          reviewId: 1,
        })),
      }),
    });
    const body = controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body;
    expect(body).toContain("discussion_r13");
    expect(body).not.toContain("discussion_r10");
    expect(body).not.toContain("discussion_r11");
    expect(body).not.toContain("discussion_r12");
  });

  it("preserves a carried reaffirmed placement's existing inline comment link", async () => {
    const acceptedFinding = finding({ title: "Accepted" });
    const acceptedPlacement = placement(acceptedFinding);
    const reaffirmedFinding = finding({ title: "Reaffirmed" });
    const reaffirmedPlacement = {
      ...placement(reaffirmedFinding),
      inlineCommentUrl: "https://github.com/acme/widgets/pull/42#discussion_r77",
    };
    const comments = [
      {
        path: "src/x.ts",
        line: 4,
        id: 50,
        url: "https://github.com/acme/widgets/pull/42#discussion_r50",
      },
      {
        path: "src/x.ts",
        line: 4,
        id: 99,
        url: "https://github.com/acme/widgets/pull/42#discussion_r99",
      },
    ];
    const { surface, controls } = createFakePrSurface({
      owner: "acme",
      repo: "widgets",
      prNumber: 42,
    });
    controls.setReviewComments(comments.map(reviewComment));
    await publishSummaryForTest({
      cfg: makeTestConfig(),
      ctx: {
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        headSha: "abc",
        hasDescriptionReviewMap: false,
      },
      prSurface: surface,
      payload: makeReviewPayload({
        findings: [acceptedFinding, reaffirmedFinding],
      }),
      ledger: createFindingLedger({
        accepted: [
          {
            kind: "posted",
            source: "review",
            placement: acceptedPlacement,
            findingId: legacyFindingId("Accepted"),
            reviewId: 1,
          },
        ],
        reaffirmed: [
          {
            id: legacyFindingId("Reaffirmed"),
            source: "review",
            severity: "P1",
            heldBy: "summary",
            placement: reaffirmedPlacement,
          },
        ],
        inlineReviewIds: [1],
        postedInlineCount: 2,
      }),
    });
    const body = controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body;
    expect(body).toContain("discussion_r50");
    expect(body).toContain("discussion_r77");
    expect(body).not.toContain("discussion_r99");
  });
});
