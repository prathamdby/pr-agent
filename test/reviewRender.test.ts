import {
  legacyFindingId,
  parseOwnedFindingMarker,
  parseOwnedFindingRows,
  renderFindingMarker,
} from "../src/review/findingIdentity/findingMarker.ts";
import { describe, expect, it } from "vitest";
import {
  formatReviewCoverageStatus,
  renderAgentFixPrompt,
  renderInlineThreadBody,
  renderLightweightReviewCompletion,
  renderReviewActionLine,
  renderFollowUpsCell,
  renderReviewPointerLensMarker,
  renderReviewSummaryComment,
  renderSpecialistReviewBody,
  renderStaleReviewMetadataComment,
  fitReviewSummaryBody,
} from "../src/review/run/reviewRender.ts";
import {
  AGENT_FIX_PROMPT_ACCORDION_SUMMARY,
  REVIEW_FINDING_FOOTNOTE_INLINE,
  REVIEW_FINDING_FOOTNOTE_SUMMARY_P3,
  REVIEW_FINDINGS_NONE,
  REVIEW_GATE_PROSE_UNASSESSED,
  REVIEW_POINTER_BODY,
  REVIEW_POINTER_NOTE_LEAD,
  REVIEW_SUMMARY_BODY_MAX_CHARS,
  REVIEW_SUMMARY_COMPACTION_NOTE,
  REVIEW_SUMMARY_FINDINGS_OMITTED_SUFFIX,
} from "../src/settings/index.ts";
import type { ReviewPayload } from "../src/review/reviewSchema.ts";
import { makeReviewPayload } from "./helpers/reviewPayloadFactory.ts";
import { reviewPolicySummaryAlert } from "../src/review/policySnapshotUse.ts";
import { REVIEW_SUMMARY_SENTINEL } from "../src/review/reviewSchema.ts";
import { planInlinePlacements } from "../src/review/placement/reviewDiffPlacement.ts";
import { cachedDiffForFiles, testPlacements } from "./helpers/reviewPublishTestHelpers.ts";

const ctx = {
  owner: "acme",
  repo: "widgets",
  prNumber: 42,
  headSha: "abc123def456",
  hasDescriptionReviewMap: false,
  summarySentinel: REVIEW_SUMMARY_SENTINEL,
  mode: "review" as const,
  runFooter: { durationMs: 680_000, model: "grok-4.5" },
  findingView: {
    completeness: "complete" as const,
    rows: [],
    blockingCount: 0,
    suppressedDismissedCount: 0,
    duplicates: [],
  },
};

function basePayload(overrides: Partial<ReviewPayload> = {}) {
  return ((pinnedReturn: ReviewPayload) => pinnedReturn)(
    makeReviewPayload({
      size: "M",
      ...overrides,
    }),
  );
}

describe("renderReviewSummaryComment", () => {
  it("(a) no findings", () => {
    const body = renderReviewSummaryComment(basePayload(), {
      ...ctx,
      placements: testPlacements(basePayload().findings),
    });
    expect(body).toContain("## PR Agent Review");
    expect(body).toContain(
      "No findings, ready to merge. <!-- pr-agent:ci-action fmt=1 -->CI has not started<!-- /pr-agent:ci-action -->. All specialists ran with full coverage.",
    );
    expect(body).toContain("[!NOTE]");
    expect(body.indexOf("[!NOTE]")).toBeLessThan(body.indexOf("<table>"));
    expect(body).not.toContain("| | |");
    expect(body).toContain("<table>");
    expect(body).toContain(REVIEW_FINDINGS_NONE);
    expect(body).toContain("<strong>Mergeability</strong>");
    expect(body).toContain(REVIEW_GATE_PROSE_UNASSESSED);
    expect(body).toContain("<strong>Blast Radius</strong>");
    expect(body).not.toContain("_No findings._");
    expect(body).not.toContain("### Findings");
    expect(body).toContain("<sub>abc123d ⋅ general ⋅ 11m 20s ⋅ grok-4.5</sub>");
    expect(body).not.toContain("Bound ·");
    expect(body).not.toContain("Rule ·");
    expect(body).not.toContain("this review ran with no binding policy");
    expect(body).not.toContain("changes take effect after merge");
  });

  it("renders the base-policy summary alerts and stays silent when policy is absent", () => {
    const baseSha = "abcdef1234567890".padEnd(40, "0");
    const changed = [{ path: ".pr-agent/tone.mdc", status: "modified" as const }];
    const applied = reviewPolicySummaryAlert(
      {
        kind: "ok",
        baseSha,
        files: [{ path: ".pr-agent/tone.mdc", blobSha: "b".repeat(40), body: "base\n" }],
        drops: [],
      },
      changed,
    );
    const failed = reviewPolicySummaryAlert(
      { kind: "unavailable", reason: "fetch_failed", baseSha },
      changed,
    );
    const missing = reviewPolicySummaryAlert(
      { kind: "unavailable", reason: "missing_base_sha" },
      changed,
    );
    expect(reviewPolicySummaryAlert({ kind: "absent", baseSha }, changed)).toBeUndefined();
    const silent = renderReviewSummaryComment(basePayload(), {
      ...ctx,
      placements: testPlacements(basePayload().findings),
    });
    const appliedBody = renderReviewSummaryComment(basePayload(), {
      ...ctx,
      placements: testPlacements(basePayload().findings),
      policyAlert: applied,
    });
    const failedBody = renderReviewSummaryComment(basePayload(), {
      ...ctx,
      placements: testPlacements(basePayload().findings),
      policyAlert: failed,
    });
    const missingBody = renderReviewSummaryComment(basePayload(), {
      ...ctx,
      placements: testPlacements(basePayload().findings),
      policyAlert: missing,
    });
    expect(applied).toBe(
      "this PR changes review policy; the review applied the base copy at abcdef1; changes take effect after merge",
    );
    expect(failed).toBe(
      "repository policy could not be read at abcdef1; this review ran with no binding policy",
    );
    expect(missing).toBe(
      "repository policy could not be read because the base commit sha was missing; this review ran with no binding policy",
    );
    expect(appliedBody).toContain(`> [!WARNING]\n> ${applied}`);
    expect(failedBody).toContain(`> [!WARNING]\n> ${failed}`);
    expect(missingBody).toContain(`> [!WARNING]\n> ${missing}`);
    expect(silent).not.toContain("[!WARNING]");
    expect(silent).not.toContain("binding policy");
  });

  it("renders a CI gate row when a CI summary is provided", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/x.ts",
          startLine: 4,
          endLine: 4,
          title: "Bug",
          detail: "Bad logic.",
          fixPrompt: "Fix it.",
        },
      ],
    });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings),
      ciSummary: {
        status: "failing",
        headline: "❌ CI failing — lint",
        failures: [
          {
            name: "lint",
            reason: "src/foo.ts:12 — Unexpected any",
            fixHint: "Fix the reported lint/format findings locally, then re-push.",
            url: "https://example.com/lint",
          },
        ],
      },
    });
    expect(body).toContain("<strong>CI</strong>");
    expect(body).toContain("CI failing");
    expect(body).toContain("Unexpected any");
    expect(body).toContain("re-push");
    expect(body.indexOf("<strong>Security</strong>")).toBeLessThan(
      body.indexOf("<strong>CI</strong>"),
    );
    const fixAll = body.indexOf(`<summary>${AGENT_FIX_PROMPT_ACCORDION_SUMMARY}</summary>`);
    expect(fixAll).toBeGreaterThan(-1);
    expect(body.indexOf("❌ CI failing — lint", fixAll)).toBeGreaterThan(fixAll);
    expect(body.indexOf("src/foo.ts:12 — Unexpected any", fixAll)).toBeGreaterThan(fixAll);
  });

  it("shows the CI gate row when Checks permission is missing", () => {
    const body = renderReviewSummaryComment(basePayload(), {
      ...ctx,
      placements: testPlacements(basePayload().findings),
      ciSummary: {
        status: "unavailable",
        headline:
          "PR Agent can't see check runs on this head. In the GitHub App settings, set Checks to Read, then run /review again.",
        failures: [],
      },
    });
    expect(body).toContain("<strong>CI</strong>");
    expect(body).toContain("Checks to Read");
  });

  it("links inline findings to review comment URLs when provided", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/x.ts",
          startLine: 4,
          endLine: 4,
          title: "Bug",
          detail: "Bad logic.",
          fixPrompt: "Fix it.",
        },
      ],
    });
    const placements = testPlacements(payload.findings).map((p) => ({
      ...p,
      inlineCommentUrl: "https://github.com/acme/widgets/pull/42#discussion_r99",
    }));
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements,
    });
    expect(body).toContain("#discussion_r99");
    expect(body).not.toContain("/blob/abc123def456/");
  });

  it("renders confidence beside severity when present", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/x.ts",
          startLine: 4,
          endLine: 4,
          title: "Bug",
          detail: "Bad logic.",
          fixPrompt: "Fix it.",
          confidence: 4,
        },
      ],
    });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings),
    });

    expect(body).toContain("<strong>P1 · c4</strong>");
  });

  it("omits confidence label when absent", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/x.ts",
          startLine: 4,
          endLine: 4,
          title: "Bug",
          detail: "Bad logic.",
          fixPrompt: "Fix it.",
        },
      ],
    });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings),
    });

    expect(body).toContain("<strong>P1</strong>");
    expect(body).not.toContain("c4");
  });

  it("(b) P0 + P3 mix", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P0",
          file: "src/index.ts",
          startLine: 10,
          endLine: 12,
          title: "Null deref on empty payload",
          detail: "payload is used before guard",
          fixPrompt: "In src/index.ts lines 10-12, add a null check before dereferencing payload.",
        },
        {
          severity: "P3",
          file: "README.md",
          startLine: 1,
          endLine: 1,
          title: "Typo in heading",
          detail: "minor",
          fixPrompt: "Fix the typo in the README heading.",
        },
      ],
    });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: [
        ...testPlacements([payload.findings[0]]),
        ...testPlacements([payload.findings[1]], { inlinePosted: false }),
      ],
    });
    expect(body).toContain("<strong>P0</strong>");
    expect(body).toContain("Null deref on empty payload");
    expect(body).not.toContain("payload is used before guard");
    expect(body).toContain("Typo in heading");
    expect(body).toContain("minor");
    expect(body).toContain("Summary only");
    expect(body).toContain(REVIEW_FINDING_FOOTNOTE_INLINE);
    expect(body).toContain(REVIEW_FINDING_FOOTNOTE_SUMMARY_P3);
    expect(body).not.toContain("<summary>Prompt to fix</summary>");
    expect(body).not.toContain("<summary>Prompt to fix — P3 · Typo in heading</summary>");
    expect(body).toContain(`<summary>${AGENT_FIX_PROMPT_ACCORDION_SUMMARY}</summary>`);
    expect(body).toContain("Fix the typo in the README heading.");
  });

  it("keeps summary-only P3 out of personal Prompt to fix accordions", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P3",
          file: "src/nits.ts",
          startLine: 3,
          endLine: 3,
          title: "Rename local",
          detail: "cosmetic",
          fixPrompt: "Rename the local in src/nits.ts.",
        },
        {
          severity: "P3",
          file: "src/nits.ts",
          startLine: 8,
          endLine: 8,
          title: "Drop dead import",
          detail: "unused",
          fixPrompt: "Remove the unused import in src/nits.ts.",
        },
      ],
    });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings, { inlinePosted: false }),
    });
    expect(body).not.toContain("<summary>Prompt to fix — P3 ·");
    expect(body).toContain(REVIEW_FINDING_FOOTNOTE_SUMMARY_P3);
    expect(body).toContain(`<summary>${AGENT_FIX_PROMPT_ACCORDION_SUMMARY}</summary>`);
    expect(body).toContain("Rename the local in src/nits.ts.");
    expect(body).toContain("Remove the unused import in src/nits.ts.");
  });

  it("shows fix prompt details for summary-only findings", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/x.ts",
          startLine: 4,
          endLine: 4,
          title: "Bug",
          detail: "Bad logic.",
          fixPrompt: "Fix src/x.ts line 4.",
        },
      ],
    });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings, { inlinePosted: false }),
    });
    expect(body).toContain("Summary only");
    expect(body).toContain("<summary>Prompt to fix — P1 · Bug</summary>");
    expect(body).toContain("Fix src/x.ts line 4.");
  });

  it("appends aggregate Fix All accordion after the findings table covering all specialists", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P0",
          file: "src/a.ts",
          startLine: 1,
          endLine: 1,
          title: "Null deref",
          detail: "Missing guard.",
          fixPrompt: "Guard null in src/a.ts.",
        },
        {
          severity: "P1",
          file: "src/b.ts",
          startLine: 2,
          endLine: 2,
          title: "Auth bypass",
          detail: "Missing check.",
          fixPrompt: "Add auth check in src/b.ts.",
        },
      ],
    });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings),
    });
    const tableClose = body.indexOf("</table>");
    const fixAll = body.indexOf(`<summary>${AGENT_FIX_PROMPT_ACCORDION_SUMMARY}</summary>`);
    expect(tableClose).toBeGreaterThan(-1);
    expect(fixAll).toBeGreaterThan(tableClose);
    expect(body).toContain("Guard null in src/a.ts.");
    expect(body).toContain("Add auth check in src/b.ts.");
    expect(body).not.toContain(REVIEW_POINTER_BODY);
  });

  it("escapes pipes and newlines in summary-only detail table cells", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/x.ts",
          startLine: 4,
          endLine: 4,
          title: "Bug",
          detail: "Bad | logic\nsecond line",
          fixPrompt: "Fix it.",
        },
      ],
    });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings, { inlinePosted: false }),
    });
    expect(body).toContain("Bad | logic second line");
    expect(body).toContain("<strong>P1</strong>");
  });

  it("escapes pipes in finding title inside table cells", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P2",
          file: "src/x.ts",
          startLine: 1,
          endLine: 1,
          title: "Bug | typo",
          detail: "minor",
          fixPrompt: "Fix title.",
        },
      ],
    });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings, { inlinePosted: false }),
    });
    expect(body).toContain("Bug | typo</a>");
  });

  it("labels summary-only accordions by severity and title", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/a.ts",
          startLine: 1,
          endLine: 1,
          title: "First",
          detail: "d1",
          fixPrompt: "fix 1",
        },
        {
          severity: "P2",
          file: "src/b.ts",
          startLine: 2,
          endLine: 2,
          title: "Second",
          detail: "d2",
          fixPrompt: "fix 2",
        },
      ],
    });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings, { inlinePosted: false }),
    });
    expect(body).toContain("<summary>Prompt to fix — P1 · First</summary>");
    expect(body).toContain("<summary>Prompt to fix — P2 · Second</summary>");
  });

  it("HTML-escapes summary-only accordion titles", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/x.ts",
          startLine: 1,
          endLine: 1,
          title: "Bug <script>",
          detail: "d",
          fixPrompt: "fix",
        },
      ],
    });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings, { inlinePosted: false }),
    });
    expect(body).toContain("<summary>Prompt to fix — P1 · Bug &lt;script&gt;</summary>");
  });

  it("opens with the action line inside a NOTE alert", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/x.ts",
          startLine: 4,
          endLine: 4,
          title: "Bug",
          detail: "Bad logic.",
          fixPrompt: "Fix it.",
        },
        {
          severity: "P3",
          file: "src/y.ts",
          startLine: 2,
          endLine: 2,
          title: "Nit",
          detail: "minor",
          fixPrompt: "Fix the nit.",
        },
      ],
    });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings),
      findingView: { ...ctx.findingView, blockingCount: 1 },
      ciSummary: { status: "passing", headline: "✅ All CI is passing", failures: [] },
      coverage: { kind: "partial", failed: ["quality"] },
    });
    expect(body).toContain(
      "1 of 2 open findings block merge. <!-- pr-agent:ci-action fmt=1 -->CI is passing<!-- /pr-agent:ci-action -->. All specialists ran except quality.",
    );
    expect(body).toContain("[!NOTE]");
    expect(body.indexOf("[!NOTE]")).toBeLessThan(body.indexOf("<table>"));
    expect(body.indexOf("1 of 2 open findings block merge")).toBeLessThan(body.indexOf("<table>"));
  });

  it("adds the follow-up count segment to the action line, singular included", () => {
    const twoPayload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/x.ts",
          startLine: 4,
          endLine: 4,
          title: "Bug",
          detail: "Bad logic.",
          fixPrompt: "Fix it.",
        },
        {
          severity: "P2",
          file: "src/y.ts",
          startLine: 2,
          endLine: 2,
          title: "Nit",
          detail: "minor",
          fixPrompt: "Fix the nit.",
        },
      ],
      followUps: ["Remove feat flag X", "Delete legacy table once v2 ships"],
    });
    const twoBody = renderReviewSummaryComment(twoPayload, {
      ...ctx,
      placements: testPlacements(twoPayload.findings),
      findingView: { ...ctx.findingView, blockingCount: 2 },
      ciSummary: { status: "passing", headline: "✅ All CI is passing", failures: [] },
    });
    expect(twoBody).toContain(
      "2 findings block merge. 2 follow-ups. <!-- pr-agent:ci-action fmt=1 -->CI is passing<!-- /pr-agent:ci-action -->. All specialists ran with full coverage.",
    );

    const onePayload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/x.ts",
          startLine: 4,
          endLine: 4,
          title: "Bug",
          detail: "Bad logic.",
          fixPrompt: "Fix it.",
        },
      ],
      followUps: ["Remove feat flag X"],
    });
    const oneBody = renderReviewSummaryComment(onePayload, {
      ...ctx,
      placements: testPlacements(onePayload.findings),
      findingView: { ...ctx.findingView, blockingCount: 1 },
      ciSummary: { status: "passing", headline: "✅ All CI is passing", failures: [] },
    });
    expect(oneBody).toContain(
      "1 finding blocks merge. 1 follow-up. <!-- pr-agent:ci-action fmt=1 -->CI is passing<!-- /pr-agent:ci-action -->. All specialists ran with full coverage.",
    );

    const zeroPayload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/x.ts",
          startLine: 4,
          endLine: 4,
          title: "Bug",
          detail: "Bad logic.",
          fixPrompt: "Fix it.",
        },
      ],
    });
    const zeroBody = renderReviewSummaryComment(zeroPayload, {
      ...ctx,
      placements: testPlacements(zeroPayload.findings),
      findingView: { ...ctx.findingView, blockingCount: 1 },
      ciSummary: { status: "passing", headline: "✅ All CI is passing", failures: [] },
    });
    expect(zeroBody).toContain(
      "1 finding blocks merge. <!-- pr-agent:ci-action fmt=1 -->CI is passing<!-- /pr-agent:ci-action -->. All specialists ran with full coverage.",
    );
    expect(zeroBody).not.toContain("follow-up");
  });

  it("uses the general summary identity for recognized legacy modes", () => {
    const payload = basePayload();
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      mode: "review-security",
      placements: testPlacements(payload.findings),
    });
    expect(body).toContain("## PR Agent Review");
    expect(body).toContain("<sub>abc123d ⋅ general ⋅ 11m 20s ⋅ grok-4.5</sub>");
  });

  it("keeps pipes in follow-ups table cells inert", () => {
    const payload = basePayload({
      followUps: ["baz | qux", "wrap <b>me</b>\nhere"],
    });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings),
    });
    expect(body).toContain(
      "<tr><td><strong>Follow-ups</strong></td><td>1. baz | qux<br>2. wrap &lt;b&gt;me&lt;/b&gt; here</td></tr>",
    );
    expect(body.match(/<strong>Follow-ups<\/strong>/g)).toHaveLength(1);
    expect(renderFollowUpsCell([])).toBe("");
    expect(renderFollowUpsCell(["one item"])).toBe("1. one item");
  });

  it("renders Mergeability and Blast Radius between CI and Follow-ups", () => {
    const payload = basePayload({
      mergeability: "Two-way: trivial to revert; only error-message rendering.",
      blastRadius: "Localized: stream error text only; no API or schema change.",
      followUps: ["Remove feat flag X", "Delete legacy table once v2 ships"],
    });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings),
      ciSummary: { status: "passing", headline: "✅ All CI is passing", failures: [] },
    });
    expect(body).toContain("1. Remove feat flag X<br>2. Delete legacy table once v2 ships");
    expect(body).toContain(
      "<tr><td><strong>Mergeability</strong></td><td>Two-way: trivial to revert; only error-message rendering.</td></tr>",
    );
    expect(body).toContain(
      "<tr><td><strong>Blast Radius</strong></td><td>Localized: stream error text only; no API or schema change.</td></tr>",
    );
    expect(body.indexOf("<strong>CI</strong>")).toBeLessThan(
      body.indexOf("<strong>Mergeability</strong>"),
    );
    expect(body.indexOf("<strong>Mergeability</strong>")).toBeLessThan(
      body.indexOf("<strong>Blast Radius</strong>"),
    );
    expect(body.indexOf("<strong>Blast Radius</strong>")).toBeLessThan(
      body.indexOf("<strong>Follow-ups</strong>"),
    );
    expect(body.match(/<strong>Follow-ups<\/strong>/g)).toHaveLength(1);
    expect(body).not.toContain(AGENT_FIX_PROMPT_ACCORDION_SUMMARY);
    expect(body.slice(0, body.indexOf("<table>"))).not.toContain("Mergeability");
    expect(body.slice(0, body.indexOf("<table>"))).not.toContain("Blast Radius");
  });

  it("omits the Follow-ups row when the list is empty", () => {
    const body = renderReviewSummaryComment(basePayload(), {
      ...ctx,
      placements: [],
    });
    expect(body).not.toContain("Follow-ups");
    expect(body).toContain("<strong>Mergeability</strong>");
    expect(body).toContain("<strong>Blast Radius</strong>");
  });

  it("renders finding text mentioning submitReview without redaction", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/x.ts",
          startLine: 4,
          endLine: 4,
          title: "Bug",
          detail: "Uses submitReview internally.",
          fixPrompt: "Fix it.",
        },
      ],
    });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings, { inlinePosted: false }),
    });

    expect(body).toContain("Uses submitReview internally.");
    expect(body).not.toContain("[redacted internal details]");
  });

  it("compacts oversized summaries while keeping every finding title visible", () => {
    const findings = Array.from({ length: 12 }, (_, i) => ({
      severity: "P2" as const,
      file: `src/f${i}.ts`,
      startLine: i + 1,
      endLine: i + 1,
      title: `Bug ${i}`,
      detail: "x".repeat(5000),
      fixPrompt: "Fix it.",
    }));
    const payload = basePayload({ findings });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings, { inlinePosted: false }),
    });

    expect(body.length).toBeLessThanOrEqual(REVIEW_SUMMARY_BODY_MAX_CHARS);
    for (const finding of findings) {
      expect(body).toContain(finding.title);
    }
    expect(body).toContain(REVIEW_SUMMARY_COMPACTION_NOTE);
  });

  it("keeps the CI digest in compact summaries when the accordion remains", () => {
    const findings = Array.from({ length: 12 }, (_, i) => ({
      severity: "P2" as const,
      file: `src/f${i}.ts`,
      startLine: i + 1,
      endLine: i + 1,
      title: `Bug ${i}`,
      detail: "x".repeat(5000),
      fixPrompt: "Fix it.",
    }));
    const payload = basePayload({ findings });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings, { inlinePosted: false }),
      ciSummary: {
        status: "failing",
        headline: "❌ CI failing — lint",
        failures: [
          {
            name: "lint",
            reason: "src/foo.ts:12 — Unexpected any",
            fixHint: "Fix the reported lint/format findings locally, then re-push.",
          },
        ],
      },
    });

    expect(body.length).toBeLessThanOrEqual(REVIEW_SUMMARY_BODY_MAX_CHARS);
    expect(body).toContain(REVIEW_SUMMARY_COMPACTION_NOTE);
    const fixAll = body.indexOf(`<summary>${AGENT_FIX_PROMPT_ACCORDION_SUMMARY}</summary>`);
    expect(fixAll).toBeGreaterThan(-1);
    expect(body.indexOf('<ci_summary untrusted="true">', fixAll)).toBeGreaterThan(fixAll);
    expect(body.indexOf("❌ CI failing — lint", fixAll)).toBeGreaterThan(fixAll);
  });

  it("drops finding rows from the tail when compact mode still exceeds the body budget", () => {
    const findings = Array.from({ length: 12 }, (_, i) => ({
      severity: "P2" as const,
      file: `src/f${i}.ts`,
      startLine: i + 1,
      endLine: i + 1,
      title: `Bug ${i}`,
      detail: "x".repeat(5000),
      fixPrompt: "Fix it.",
    }));
    const payload = basePayload({ findings });
    const body = fitReviewSummaryBody(
      payload,
      {
        ...ctx,
        placements: testPlacements(payload.findings, { inlinePosted: false }),
        findingView: { ...ctx.findingView, blockingCount: 12 },
      },
      2_500,
    );

    expect(body.length).toBeLessThanOrEqual(2_500);
    expect(body).toContain(REVIEW_SUMMARY_COMPACTION_NOTE);
    expect(body).toContain(REVIEW_SUMMARY_FINDINGS_OMITTED_SUFFIX);
    expect(body).toContain("Bug 0");
    expect(body).not.toContain("Bug 9");
    expect(body).toMatchSnapshot();
  });

  it("does not render a merge verdict row", () => {
    const payload = basePayload();
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings),
    });
    expect(body).not.toContain("Merge verdict");
    expect(body).not.toContain("No blocking findings on this pass");
  });

  it("does not render a blocking-count fallback when blocking findings are present", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P0",
          file: "src/x.ts",
          startLine: 1,
          endLine: 1,
          title: "Critical bug",
          detail: "d",
          fixPrompt: "fix",
        },
        {
          severity: "P1",
          file: "src/y.ts",
          startLine: 2,
          endLine: 2,
          title: "High bug",
          detail: "d",
          fixPrompt: "fix",
        },
      ],
    });
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings),
    });
    expect(body).not.toContain("blocking finding");
    expect(body).not.toContain("Blocking finding");
  });

  it("appends review map link when hasDescriptionReviewMap is true", () => {
    const payload = basePayload();
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      hasDescriptionReviewMap: true,
      placements: testPlacements(payload.findings),
    });
    expect(body).toContain(
      "See the [review map](https://github.com/acme/widgets/pull/42) in the PR description.",
    );
  });

  it("omits review map link when hasDescriptionReviewMap is false", () => {
    const payload = basePayload();
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings),
    });
    expect(body).not.toContain("review map");
    expect(body).not.toContain("file walkthrough");
  });

  it("counts every accepted table row on the action line after compaction omits rows", () => {
    const findings = Array.from({ length: 12 }, (_, i) => ({
      severity: "P2" as const,
      file: `src/f${i}.ts`,
      startLine: i + 1,
      endLine: i + 1,
      title: `Bug ${i}`,
      detail: "x".repeat(5000),
      fixPrompt: "Fix it.",
    }));
    const payload = basePayload({ findings });
    const body = fitReviewSummaryBody(
      payload,
      {
        ...ctx,
        placements: testPlacements(payload.findings, { inlinePosted: false }),
        findingView: { ...ctx.findingView, blockingCount: 12 },
      },
      2_500,
    );
    expect(body).toContain("12 findings block merge.");
    expect(body).toContain(REVIEW_SUMMARY_FINDINGS_OMITTED_SUFFIX);
  });

  it("trims marked summary rows when they alone exceed the body budget", () => {
    const findings = Array.from({ length: 40 }, (_, i) => ({
      severity: "P2" as const,
      file: `src/f${i}.ts`,
      startLine: i + 1,
      endLine: i + 1,
      title: `Bug ${i}`,
      detail: "x".repeat(5000),
      fixPrompt: "Fix it.",
    }));
    const payload = basePayload({ findings });
    const placements = testPlacements(payload.findings, { inlinePosted: false }).map(
      (placement, i) => ({
        ...placement,
        findingRow: {
          id: legacyFindingId(`row-${i}`),
          lens: "correctness" as const,
          severity: placement.finding.severity,
          path: placement.finding.file,
          line: placement.finding.startLine,
          title: placement.finding.title,
        },
      }),
    );
    const body = fitReviewSummaryBody(payload, { ...ctx, placements }, 6_000);

    expect(body.length).toBeLessThanOrEqual(6_000);
    const rows = parseOwnedFindingRows({ body, authorLogin: "pr-agent[bot]" }, "pr-agent[bot]");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(40);
    expect(body).toContain(`${40 - rows.length} ${REVIEW_SUMMARY_FINDINGS_OMITTED_SUFFIX}`);
  });

  it("keeps finding rows when only the fix-all prompt overflows the body budget", () => {
    const findings = Array.from({ length: 12 }, (_, i) => ({
      severity: "P2" as const,
      file: `src/f${i}.ts`,
      startLine: i + 1,
      endLine: i + 1,
      title: `Bug ${i}`,
      detail: "Short detail.",
      fixPrompt: "y".repeat(3000),
    }));
    const payload = basePayload({ findings });
    const body = fitReviewSummaryBody(
      payload,
      { ...ctx, placements: testPlacements(payload.findings, { inlinePosted: false }) },
      2_500,
    );

    expect(body.length).toBeLessThanOrEqual(2_500);
    expect(body).toContain("Bug 0");
    expect(body).not.toContain(REVIEW_FINDINGS_NONE);
  });

  it("names omitted findings in the table when no finding row fits", () => {
    const findings = Array.from({ length: 3 }, (_, i) => ({
      severity: "P2" as const,
      file: `src/f${i}.ts`,
      startLine: i + 1,
      endLine: i + 1,
      title: `Bug ${i}`,
      detail: "Short detail.",
      fixPrompt: "Fix it.",
    }));
    const payload = basePayload({ findings });
    const body = fitReviewSummaryBody(
      payload,
      { ...ctx, placements: testPlacements(payload.findings, { inlinePosted: false }) },
      0,
    );

    expect(body).not.toContain(REVIEW_FINDINGS_NONE);
    expect(body).not.toContain("Bug 0");
    expect(body).toContain(`3 ${REVIEW_SUMMARY_FINDINGS_OMITTED_SUFFIX}`);
  });
});

describe("review action line helpers", () => {
  it("says how many open findings block merge", () => {
    const line = (openCount: number, blockingCount: number) =>
      renderReviewActionLine({
        openCount,
        blockingCount,
        followUpCount: 0,
        ciStatusText: "CI is passing",
        coverageStatusText: "with full coverage",
      });
    expect(line(1, 0)).toBe(
      "1 open finding, none blocks merge. CI is passing. All specialists ran with full coverage.",
    );
    expect(line(3, 0)).toBe(
      "3 open findings, none block merge. CI is passing. All specialists ran with full coverage.",
    );
    expect(line(3, 1)).toBe(
      "1 of 3 open findings block merge. CI is passing. All specialists ran with full coverage.",
    );
    expect(line(3, 3)).toBe(
      "3 findings block merge. CI is passing. All specialists ran with full coverage.",
    );
  });

  it("formats coverage for full, partial, and none", () => {
    expect(formatReviewCoverageStatus({ kind: "full", failed: [] })).toBe("with full coverage");
    expect(formatReviewCoverageStatus({ kind: "partial", failed: ["quality"] })).toBe(
      "except quality",
    );
    expect(formatReviewCoverageStatus({ kind: "partial", failed: ["quality", "tests"] })).toBe(
      "except quality and tests",
    );
    expect(
      formatReviewCoverageStatus({
        kind: "none",
        failed: ["correctness", "security", "quality", "tests"],
      }),
    ).toBe("with no coverage (correctness, security, quality, and tests failed)");
    expect(formatReviewCoverageStatus({ kind: "partial", failed: [], unread: true })).toBe(
      "with unread files",
    );
    expect(formatReviewCoverageStatus({ kind: "partial", failed: ["quality"], unread: true })).toBe(
      "except quality, with unread files",
    );
    expect(
      formatReviewCoverageStatus({ kind: "partial", failed: [], unjudged: ["tests", "quality"] }),
    ).toBe("not judged: tests and quality");
    expect(
      formatReviewCoverageStatus({
        kind: "partial",
        failed: ["security"],
        unjudged: ["tests"],
      }),
    ).toBe("except security, not judged: tests");
  });

  it("says the review was not fully judged when a lens never finished", () => {
    const body = renderReviewSummaryComment(basePayload(), {
      ...ctx,
      placements: [],
      coverage: { kind: "partial", failed: [], unjudged: ["tests", "quality"] },
    });
    expect(body).toContain(
      "Review not fully judged. <!-- pr-agent:ci-action fmt=1 -->CI has not started<!-- /pr-agent:ci-action -->. All specialists ran not judged: tests and quality.",
    );
    expect(body).toContain("Judgment did not finish for tests and quality.");
    const marker = body.slice(
      body.indexOf("<!-- pr-agent:ci-action"),
      body.indexOf("<!-- /pr-agent:ci-action -->"),
    );
    expect(marker).toContain("CI has not started");
    expect(marker).not.toContain("Review not fully judged");
    expect(marker).not.toContain("not judged");
  });

  it("does not say ready to merge when changed files were not opened", () => {
    expect(
      renderReviewActionLine({
        openCount: 0,
        blockingCount: 0,
        followUpCount: 0,
        ciStatusText: "CI is passing",
        coverageStatusText: "with unread files",
        suppressReadyToMerge: true,
      }),
    ).toBe("No findings. CI is passing. All specialists ran with unread files.");
  });

  it("joins the three action-line facts", () => {
    expect(
      renderReviewActionLine({
        openCount: 0,
        blockingCount: 0,
        followUpCount: 0,
        ciStatusText: "CI has not started",
        coverageStatusText: "with full coverage",
      }),
    ).toBe(
      "No findings, ready to merge. CI has not started. All specialists ran with full coverage.",
    );
    expect(
      renderReviewActionLine({
        openCount: 1,
        blockingCount: 1,
        followUpCount: 0,
        ciStatusText: "CI is failing",
        coverageStatusText: "except security",
      }),
    ).toBe("1 finding blocks merge. CI is failing. All specialists ran except security.");
  });

  it("adds the follow-up count segment between findings and CI, singular included", () => {
    expect(
      renderReviewActionLine({
        openCount: 2,
        blockingCount: 2,
        followUpCount: 2,
        ciStatusText: "CI is passing",
        coverageStatusText: "with full coverage",
      }),
    ).toBe(
      "2 findings block merge. 2 follow-ups. CI is passing. All specialists ran with full coverage.",
    );
    expect(
      renderReviewActionLine({
        openCount: 1,
        blockingCount: 1,
        followUpCount: 1,
        ciStatusText: "CI is failing",
        coverageStatusText: "except security",
      }),
    ).toBe(
      "1 finding blocks merge. 1 follow-up. CI is failing. All specialists ran except security.",
    );
    expect(
      renderReviewActionLine({
        openCount: 0,
        blockingCount: 0,
        followUpCount: 3,
        ciStatusText: "CI has not started",
        coverageStatusText: "with full coverage",
      }),
    ).toBe(
      "No findings, ready to merge. CI has not started. All specialists ran with full coverage.",
    );
  });

  it("names skipped tests on full and partial coverage", () => {
    expect(
      renderReviewActionLine({
        openCount: 0,
        blockingCount: 0,
        followUpCount: 0,
        ciStatusText: "CI is passing",
        coverageStatusText: "with full coverage",
        skipped: ["tests"],
      }),
    ).toBe(
      "No findings, ready to merge. CI is passing. Specialists ran with full coverage; tests skipped as not applicable.",
    );
    expect(
      renderReviewActionLine({
        openCount: 0,
        blockingCount: 0,
        followUpCount: 0,
        ciStatusText: "CI is failing",
        coverageStatusText: "except security",
        skipped: ["tests"],
      }),
    ).toBe(
      "No findings, ready to merge. CI is failing. Specialists ran except security; tests skipped as not applicable.",
    );
    const fullBody = renderReviewSummaryComment(basePayload(), {
      ...ctx,
      placements: [],
      coverage: { kind: "full", failed: [], skipped: ["tests"] },
    });
    expect(fullBody).toContain(
      "Specialists ran with full coverage; tests skipped as not applicable.",
    );
    const partialBody = renderReviewSummaryComment(basePayload(), {
      ...ctx,
      placements: [],
      coverage: { kind: "partial", failed: ["security"], skipped: ["tests"] },
    });
    expect(partialBody).toContain(
      "Specialists ran except security; tests skipped as not applicable.",
    );
    const skippedSecurityBody = renderReviewSummaryComment(basePayload(), {
      ...ctx,
      placements: [],
      coverage: { kind: "partial", failed: [], skipped: ["security"] },
    });
    expect(skippedSecurityBody).not.toContain("ready to merge");
    expect(skippedSecurityBody).not.toContain("with full coverage");
    expect(skippedSecurityBody).toContain("> No findings.");
    expect(skippedSecurityBody).toContain(
      "Specialists ran with partial coverage; security skipped as not applicable.",
    );
  });
});

const inlineCtx = {
  owner: "acme",
  repo: "widgets",
  prNumber: 42,
  headSha: "abc123def456",
  hasDescriptionReviewMap: false,
};

const inlineIdentity = { id: legacyFindingId("inline-thread"), lens: "correctness" as const };

describe("renderInlineThreadBody", () => {
  it("P0 with fixPrompt accordion", () => {
    const body = renderInlineThreadBody(
      {
        severity: "P0",
        file: "src/a.ts",
        startLine: 5,
        endLine: 7,
        title: "Race on shared map",
        detail: "Concurrent writes without lock.",
        fixPrompt: "Guard the map with a mutex or use Ref.modify.",
      },
      inlineCtx,
      inlineIdentity,
    );
    expect(body).toMatchSnapshot();
    expect(body).toContain("<details>");
    expect(body).toContain("Prompt to fix");
    expect(body).toContain("Repository: acme/widgets");
    expect(body).toContain("[P0] @src/a.ts lines 5-7");
    expect(body).toContain("Guard the map with a mutex");
    expect(body.split("\n").at(-1)).toBe(
      renderFindingMarker({ ...inlineIdentity, severity: "P0" }),
    );
    expect(
      parseOwnedFindingMarker({ body, authorLogin: "pr-agent[bot]", isRoot: true }, "pr-agent"),
    ).toEqual({ ...inlineIdentity, severity: "P0" });
  });

  it("keeps the trailing marker the only parseable one when finding text echoes markers", () => {
    const echoed = renderFindingMarker({
      id: legacyFindingId("echoed"),
      lens: "security",
      severity: "P0",
    });
    const body = renderInlineThreadBody(
      {
        severity: "P1",
        file: "src/a.ts",
        startLine: 5,
        endLine: 5,
        title: "Echoed marker",
        detail: `The fixture contains:\n${echoed}\nand more.`,
        fixPrompt: `Remove\n${echoed}`,
        suggestedCode: echoed,
      },
      inlineCtx,
      inlineIdentity,
    );

    expect(body).not.toContain("```suggestion");
    expect(body.split("\n").filter((line) => line === echoed)).toEqual([]);
    expect(
      parseOwnedFindingMarker({ body, authorLogin: "pr-agent[bot]", isRoot: true }, "pr-agent"),
    ).toEqual({ ...inlineIdentity, severity: "P1" });
  });

  it("P1 with fixPrompt accordion", () => {
    const body = renderInlineThreadBody(
      {
        severity: "P1",
        file: "src/b.ts",
        startLine: 1,
        endLine: 1,
        title: "Missing await",
        detail: "Promise not awaited in handler.",
        fixPrompt: "Await the promise before returning.",
      },
      inlineCtx,
      inlineIdentity,
    );
    expect(body).toMatchSnapshot();
  });

  it("escapes triple backticks in fixPrompt inside accordion fence", () => {
    const body = renderInlineThreadBody(
      {
        severity: "P1",
        file: "src/b.ts",
        startLine: 1,
        endLine: 1,
        title: "Fence break",
        detail: "Model returned markdown fences.",
        fixPrompt: "Wrap with ```ts and close with ```",
      },
      inlineCtx,
      inlineIdentity,
    );
    expect(body).toContain("\\`\\`\\`ts");
    expect(body).not.toContain("Wrap with ```ts");
  });

  it("renders single-line suggestedCode as a suggestion fence", () => {
    const body = renderInlineThreadBody(
      {
        severity: "P1",
        file: "src/b.ts",
        startLine: 1,
        endLine: 1,
        title: "Missing await",
        detail: "Promise not awaited in handler.",
        fixPrompt: "Await the promise before returning.",
        suggestedCode: "return await run();",
      },
      inlineCtx,
      inlineIdentity,
    );

    expect(body).toContain("```suggestion\nreturn await run();\n```");
  });

  it("does not render suggestedCode for multi-line anchors", () => {
    const body = renderInlineThreadBody(
      {
        severity: "P1",
        file: "src/b.ts",
        startLine: 1,
        endLine: 2,
        title: "Missing await",
        detail: "Promise not awaited in handler.",
        fixPrompt: "Await the promise before returning.",
        suggestedCode: "return await run();",
      },
      inlineCtx,
      inlineIdentity,
    );

    expect(body).not.toContain("```suggestion");
  });

  it("drops suggestedCode when it contains a fence breaker", () => {
    const body = renderInlineThreadBody(
      {
        severity: "P1",
        file: "src/b.ts",
        startLine: 1,
        endLine: 1,
        title: "Fence break",
        detail: "Model returned markdown fences.",
        fixPrompt: "Replace the return statement.",
        suggestedCode: "return ```literal```;",
      },
      inlineCtx,
      inlineIdentity,
    );

    expect(body).not.toContain("```suggestion");
    expect(body).not.toContain("\\`\\`\\`literal");
  });

  it("appends a Bound footer after Prompt to fix for each bound path", () => {
    const body = renderInlineThreadBody(
      {
        severity: "P2",
        file: "src/review/foo.ts",
        startLine: 10,
        endLine: 12,
        title: "Cross-layer import",
        detail: "Worker imports a web-only module.",
        fixPrompt: "Move the shared helper into a neutral module.",
      },
      inlineCtx,
      inlineIdentity,
      [".pr-agent/web-worker-boundary.mdc"],
    );

    expect(body).toContain("</details>\n\n<sub>Bound · .pr-agent/web-worker-boundary.mdc</sub>");
    expect(
      body.endsWith(
        `<sub>Bound · .pr-agent/web-worker-boundary.mdc</sub>\n\n${renderFindingMarker({
          ...inlineIdentity,
          severity: "P2",
        })}`,
      ),
    ).toBe(true);
    expect(body).not.toContain("Rule ·");
  });

  it("lists several bound paths as one subscript line each", () => {
    const body = renderInlineThreadBody(
      {
        severity: "P2",
        file: "src/review/foo.ts",
        startLine: 10,
        endLine: 12,
        title: "Cross-layer import",
        detail: "Worker imports a web-only module.",
        fixPrompt: "Move the shared helper into a neutral module.",
      },
      inlineCtx,
      inlineIdentity,
      [".pr-agent/module-layout.mdc", ".pr-agent/web-worker-boundary.mdc"],
    );

    expect(body).toContain("<sub>Bound · .pr-agent/module-layout.mdc</sub>");
    expect(body).toContain("<sub>Bound · .pr-agent/web-worker-boundary.mdc</sub>");
  });

  it("omits the Bound footer when no paths are bound", () => {
    const body = renderInlineThreadBody(
      {
        severity: "P1",
        file: "src/b.ts",
        startLine: 1,
        endLine: 1,
        title: "Missing await",
        detail: "Promise not awaited in handler.",
        fixPrompt: "Await the promise before returning.",
      },
      inlineCtx,
      inlineIdentity,
    );

    expect(body).not.toContain("<sub>Bound");
    expect(body).not.toContain("<sub>Rule");
  });

  it("HTML-escapes bound paths in the subscript footer", () => {
    const body = renderInlineThreadBody(
      {
        severity: "P3",
        file: "src/b.ts",
        startLine: 1,
        endLine: 1,
        title: "Style",
        detail: "Formatting.",
        fixPrompt: "Reformat.",
      },
      inlineCtx,
      inlineIdentity,
      [".pr-agent/evil<script>.mdc"],
    );

    expect(body).toContain("<sub>Bound · .pr-agent/evil&lt;script&gt;.mdc</sub>");
    expect(body).not.toContain("<sub>Bound · .pr-agent/evil<script>.mdc</sub>");
  });
});

describe("renderAgentFixPrompt", () => {
  const renderCtx = {
    owner: "acme",
    repo: "widgets",
    prNumber: 42,
    headSha: "abc123def456",
    hasDescriptionReviewMap: false,
  };

  it("includes PR metadata, fixPrompt verbatim, P3 tagging, and severity-first order", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P2",
          file: "src/b.ts",
          startLine: 20,
          endLine: 22,
          title: "Off-by-one",
          detail: "Slice excludes last item.",
          fixPrompt: "In src/b.ts lines 20-22, adjust slice end index.",
        },
        {
          severity: "P0",
          file: "src/a.ts",
          startLine: 5,
          endLine: 7,
          title: "Race on shared map",
          detail: "Concurrent writes without lock.",
          fixPrompt: "In src/a.ts lines 5-7, guard the map with a mutex.",
        },
        {
          severity: "P3",
          file: "README.md",
          startLine: 1,
          endLine: 1,
          title: "Typo in heading",
          detail: "minor typo",
          fixPrompt: "Fix the typo in the README heading.",
        },
      ],
    });
    const prompt = renderAgentFixPrompt(
      payload,
      renderCtx,
      planInlinePlacements(
        payload.findings,
        cachedDiffForFiles([
          { file: "src/a.ts", lines: [5, 6, 7] },
          { file: "src/b.ts", lines: [20, 21, 22] },
        ]),
      ),
    );

    expect(prompt).toMatchSnapshot();
    expect(prompt).toContain("Repository: acme/widgets");
    expect(prompt).toContain("Pull request: #42");
    expect(prompt).toContain("Head SHA: abc123def456");
    expect(prompt.indexOf("[P0] @src/a.ts")).toBeLessThan(prompt.indexOf("[P2] @src/b.ts"));
    expect(prompt.indexOf("[P2] @src/b.ts")).toBeLessThan(prompt.indexOf("[P3] @README.md"));
    expect(prompt).toContain("In src/a.ts lines 5-7, guard the map with a mutex.");
    expect(prompt).not.toContain("Concurrent writes without lock.");
    expect(prompt).toContain("[P3] @README.md line 1");
    expect(prompt).toContain("Fix the typo in the README heading.");
    expect(prompt).toContain("[inline thread omitted — summary only]");
    expect(prompt).not.toContain("minor typo");
  });

  it("tags unanchored P0–P2 findings as summary-only in agent fix prompt", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "b.ts",
          startLine: 2,
          endLine: 2,
          title: "Anchored inline",
          detail: "d",
          fixPrompt: "Fix b.ts line 2.",
        },
        {
          severity: "P2",
          file: "a.ts",
          startLine: 99,
          endLine: 99,
          title: "Off diff",
          detail: "d",
          fixPrompt: "Fix a.ts line 99.",
        },
      ],
    });
    const diffIndex = cachedDiffForFiles([{ file: "b.ts", lines: [2] }]);
    const prompt = renderAgentFixPrompt(
      payload,
      renderCtx,
      planInlinePlacements(payload.findings, diffIndex),
    );

    expect(prompt.indexOf("[P1]")).toBeLessThan(prompt.indexOf("[P2]"));
    expect(prompt).toContain("[inline thread omitted — summary only]");
    expect(prompt).not.toContain("[inline thread omitted — severity cap]");
  });

  it("uses singular line range for single-line findings", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/single.ts",
          startLine: 9,
          endLine: 9,
          title: "Missing await",
          detail: "d",
          fixPrompt: "Await the promise.",
        },
      ],
    });
    const prompt = renderAgentFixPrompt(
      payload,
      renderCtx,
      planInlinePlacements(payload.findings, undefined),
    );

    expect(prompt).toContain("@src/single.ts line 9");
    expect(prompt).not.toContain("lines 9-9");
  });

  it("tags invalid anchors as summary-only in agent fix prompt", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/x.ts",
          startLine: 99,
          endLine: 99,
          title: "Off diff",
          detail: "d",
          fixPrompt: "Fix src/x.ts line 99.",
        },
      ],
    });
    const prompt = renderAgentFixPrompt(
      payload,
      renderCtx,
      planInlinePlacements(payload.findings, undefined),
    );

    expect(prompt).toContain("[inline thread omitted — summary only]");
    expect(prompt).not.toContain("[inline thread omitted — severity cap]");
  });

  it("appends CI summary plain text after findings inside an untrusted block", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/a.ts",
          startLine: 1,
          endLine: 1,
          title: "Bug",
          detail: "d",
          fixPrompt: "Fix src/a.ts line 1.",
        },
      ],
    });
    const prompt = renderAgentFixPrompt(
      payload,
      renderCtx,
      planInlinePlacements(payload.findings, undefined),
      {
        status: "failing",
        headline: "❌ CI failing — lint",
        failures: [
          {
            name: "lint",
            reason: "src/foo.ts:12 — Unexpected any",
            fixHint: "Fix the reported lint/format findings locally, then re-push.",
          },
        ],
      },
    );

    expect(prompt).toContain("Fix src/a.ts line 1.");
    expect(prompt.indexOf("Findings:")).toBeLessThan(
      prompt.indexOf('<ci_summary untrusted="true">'),
    );
    expect(prompt).toContain("❌ CI failing — lint");
    expect(prompt).toContain("src/foo.ts:12 — Unexpected any");
    expect(prompt).toContain("Fix the reported lint/format findings locally, then re-push.");
    expect(prompt.endsWith("</ci_summary>")).toBe(true);
  });

  it("appends numbered follow-ups after findings and before the CI summary", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/a.ts",
          startLine: 1,
          endLine: 1,
          title: "Bug",
          detail: "d",
          fixPrompt: "Fix src/a.ts line 1.",
        },
      ],
      followUps: ["Remove feat flag X", "Delete legacy table once v2 ships"],
    });
    const prompt = renderAgentFixPrompt(
      payload,
      renderCtx,
      planInlinePlacements(payload.findings, undefined),
      { status: "passing", headline: "✅ All CI is passing", failures: [] },
    );

    expect(prompt).toContain(
      "Follow-ups:\n\n1. Remove feat flag X\n2. Delete legacy table once v2 ships",
    );
    expect(prompt.indexOf("Fix src/a.ts line 1.")).toBeLessThan(prompt.indexOf("Follow-ups:"));
    expect(prompt.indexOf("Follow-ups:")).toBeLessThan(
      prompt.indexOf('<ci_summary untrusted="true">'),
    );
    expect(prompt).not.toContain("Mergeability");
    expect(prompt).not.toContain("Blast Radius");
    expect(prompt).not.toContain(REVIEW_GATE_PROSE_UNASSESSED);
  });

  it("escapes code fences in follow-up fix-prompt lines", () => {
    const payload = basePayload({
      followUps: ["Remove flag X```after the fence"],
    });
    const prompt = renderAgentFixPrompt(
      payload,
      renderCtx,
      planInlinePlacements(payload.findings, undefined),
    );

    expect(prompt).toContain("1. Remove flag X\\`\\`\\`after the fence");
  });

  it("omits the follow-ups section when the list is empty", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/a.ts",
          startLine: 1,
          endLine: 1,
          title: "Bug",
          detail: "d",
          fixPrompt: "Fix src/a.ts line 1.",
        },
      ],
    });
    const prompt = renderAgentFixPrompt(
      payload,
      renderCtx,
      planInlinePlacements(payload.findings, undefined),
    );

    expect(prompt).not.toContain("Follow-ups:");
  });

  it("escapes triple backticks in CI digest fields inside the accordion fence", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/a.ts",
          startLine: 1,
          endLine: 1,
          title: "Bug",
          detail: "d",
          fixPrompt: "Fix src/a.ts line 1.",
        },
      ],
    });
    const prompt = renderAgentFixPrompt(
      payload,
      renderCtx,
      planInlinePlacements(payload.findings, undefined),
      {
        status: "failing",
        headline: "❌ CI failing — lint",
        failures: [
          {
            name: "lint",
            reason: "Wrap with ```ts before returning.",
            fixHint: "Close with ``` after the patch.",
          },
        ],
      },
    );

    expect(prompt).toContain("\\`\\`\\`ts");
    expect(prompt).toContain("\\`\\`\\` after");
    expect(prompt).not.toContain("Wrap with ```ts");
    expect(prompt).not.toContain("Close with ``` after");
  });

  it("appends a passing CI headline after findings", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/a.ts",
          startLine: 1,
          endLine: 1,
          title: "Bug",
          detail: "d",
          fixPrompt: "Fix src/a.ts line 1.",
        },
      ],
    });
    const prompt = renderAgentFixPrompt(
      payload,
      renderCtx,
      planInlinePlacements(payload.findings, undefined),
      { status: "passing", headline: "✅ All CI is passing", failures: [] },
    );

    expect(prompt.indexOf("Findings:")).toBeLessThan(prompt.indexOf("✅ All CI is passing"));
    expect(prompt).toContain('<ci_summary untrusted="true">');
    expect(prompt.endsWith("</ci_summary>")).toBe(true);
  });

  it("omits CI text when summary status is none", () => {
    const payload = basePayload({
      findings: [
        {
          severity: "P1",
          file: "src/a.ts",
          startLine: 1,
          endLine: 1,
          title: "Bug",
          detail: "d",
          fixPrompt: "Fix src/a.ts line 1.",
        },
      ],
    });
    const prompt = renderAgentFixPrompt(
      payload,
      renderCtx,
      planInlinePlacements(payload.findings, undefined),
      { status: "none", headline: "No CI checks on this head", failures: [] },
    );
    expect(prompt).not.toContain("No CI checks on this head");
    expect(prompt).not.toContain("ci_summary");
  });

  it("renders no-CI table and action copy while omitting none from the agent fix prompt", () => {
    const payload = basePayload();
    const body = renderReviewSummaryComment(payload, {
      ...ctx,
      placements: testPlacements(payload.findings),
      ciSummary: { status: "none", headline: "No CI checks on this head", failures: [] },
    });
    expect(body).toContain("No CI checks on this head");
    expect(body).toContain(
      "<!-- pr-agent:ci-action fmt=1 -->No CI checks ran on this head<!-- /pr-agent:ci-action -->",
    );
    expect(body).toContain("<strong>CI</strong>");
    const prompt = renderAgentFixPrompt(
      payload,
      renderCtx,
      planInlinePlacements(payload.findings, undefined),
      { status: "none", headline: "No CI checks on this head", failures: [] },
    );
    expect(prompt).not.toContain("No CI checks on this head");
  });
});

describe("renderSpecialistReviewBody", () => {
  const progressCommentUrl = "https://github.com/acme/widgets/pull/42#issuecomment-99";

  it("renders NOTE then specialist tagline with progress stub link and no Fix All", () => {
    const body = renderSpecialistReviewBody({
      specialist: "security",
      progressCommentUrl,
    });

    expect(body).toContain("[!NOTE]");
    expect(body).toContain(
      `Track this run on the [progress stub](${progressCommentUrl}) in the PR conversation.`,
    );
    expect(body).toContain("Here's what the security found.");
    expect(body.indexOf("[!NOTE]")).toBeLessThan(body.indexOf("Here's what the security found."));
    expect(body).not.toContain(REVIEW_POINTER_BODY);
    expect(body).not.toContain(REVIEW_POINTER_NOTE_LEAD);
    expect(body).not.toContain("<details>");
    expect(body).not.toContain(AGENT_FIX_PROMPT_ACCORDION_SUMMARY);
  });

  it("swaps the specialist id in the tagline", () => {
    expect(
      renderSpecialistReviewBody({
        specialist: "correctness",
        progressCommentUrl,
      }),
    ).toContain("Here's what the correctness found.");
    expect(
      renderSpecialistReviewBody({
        specialist: "quality",
        progressCommentUrl,
      }),
    ).toContain("Here's what the quality found.");
    expect(
      renderSpecialistReviewBody({
        specialist: "tests",
        progressCommentUrl,
      }),
    ).toContain("Here's what the tests found.");
  });

  it("appends the review pointer lens marker for triage recognition", () => {
    const body = renderSpecialistReviewBody({
      specialist: "security",
      progressCommentUrl,
      lensMarker: renderReviewPointerLensMarker("review"),
    });
    expect(body.endsWith(renderReviewPointerLensMarker("review"))).toBe(true);
  });
});

describe("renderLightweightReviewCompletion", () => {
  const lightweightFooter = {
    headSha: "abc123def456",
    durationMs: 12_000,
    model: "grok-4.5",
  };

  it("preserves sentinel, alert, and table structure", () => {
    const body = renderLightweightReviewCompletion(lightweightFooter);
    expect(body).toContain("## PR Agent Review");
    expect(body).toContain("[!NOTE]");
    expect(body).toContain("<table>");
    expect(body).not.toContain("| | |");
    expect(body).not.toContain("—");
    expect(body).toContain("Use /review for a full review.");
    expect(body).toContain("<sub>abc123d ⋅ general ⋅ 12s ⋅ grok-4.5</sub>");
    expect(body).toContain(REVIEW_SUMMARY_SENTINEL);
    expect(body).toContain(
      "<!-- pr-agent:review-meta headSha=abc123def456 lens=review stale=false -->",
    );
  });

  it("includes a CI cell when a summary is provided", () => {
    const body = renderLightweightReviewCompletion(lightweightFooter, {
      ciSummary: { status: "passing", headline: "All CI is passing", failures: [] },
      ciVersion: 3,
    });
    expect(body).toContain("<!-- pr-agent:ci-summary");
    expect(body).toContain("All CI is passing");
  });
});

describe("review hardening render helpers", () => {
  it("embeds stale review metadata in summary comment", () => {
    const body = renderReviewSummaryComment(basePayload(), {
      ...ctx,
      mode: "review",
      staleReview: true,
      placements: testPlacements(basePayload().findings),
    });
    expect(body).toContain(
      renderStaleReviewMetadataComment({
        headSha: ctx.headSha,
        mode: "review",
        stale: true,
      }),
    );
  });

  it("sanitizes invalid headSha in stale review metadata", () => {
    expect(
      renderStaleReviewMetadataComment({
        headSha: "not-a-sha -->",
        mode: "review",
        stale: false,
      }),
    ).toBe("<!-- pr-agent:review-meta headSha=invalid lens=review stale=false -->");
  });

  it("escapes double hyphens in stale review metadata attrs", () => {
    const comment = renderStaleReviewMetadataComment({
      headSha: "abc1234",
      mode: "review-security",
      stale: true,
    });
    expect(comment).toBe(
      "<!-- pr-agent:review-meta headSha=abc1234 lens=review-security stale=true -->",
    );
    expect(comment.slice(4, -3)).not.toContain("--");
  });
});
