import { describe, expect, it } from "vitest";
import {
  CI_PROJECTION_FORMAT,
  CI_SUMMARY_CELL_END,
  CI_SUMMARY_CELL_START,
  formatCiSummaryPlainText,
  mergeCiSummaryWithFacts,
  parseCiSummaryMarkerVersion,
  renderCiSummaryCell,
  shouldIncludeCiInAgentFixPrompt,
  shouldRenderCiSummaryRow,
  applyCiProjectionBodyUpdate,
  parseCiSummaryMarker,
  renderCiActionPhrase,
  renderVerificationFailureBlock,
  formatReviewActionLineCiStatus,
} from "../src/review/ci.ts";
import type { CiSummary } from "../src/review/ci.ts";
import {
  REVIEW_CI_SUMMARY_MAX_FAILURES,
  VERIFICATION_FAILURE_TEXT,
} from "../src/settings/index.ts";

describe("renderCiSummary", () => {
  it("formats failing CI fields as plain text for the agent fix prompt", () => {
    const text = formatCiSummaryPlainText({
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
      permissionNote: "Grant Actions: Read for richer digests.",
    });
    expect(text).toBe(
      [
        "❌ CI failing — lint",
        "",
        "lint",
        "https://example.com/lint",
        "src/foo.ts:12 — Unexpected any",
        "Fix the reported lint/format findings locally, then re-push.",
        "",
        "Grant Actions: Read for richer digests.",
      ].join("\n"),
    );
  });

  it("keeps each failure block intact with a blank line between failures", () => {
    const text = formatCiSummaryPlainText({
      status: "failing",
      headline: "❌ CI failing — lint, test",
      failures: [
        {
          name: "lint",
          reason: "Unexpected any",
          fixHint: "Remove the any.",
        },
        {
          name: "test",
          reason: "Assertion failed",
          fixHint: "Update the expectation.",
        },
      ],
    });
    expect(text).toBe(
      [
        "❌ CI failing — lint, test",
        "",
        "lint",
        "Unexpected any",
        "Remove the any.",
        "",
        "test",
        "Assertion failed",
        "Update the expectation.",
      ].join("\n"),
    );
  });

  it("keeps a permission note without failures and drops whitespace-only notes", () => {
    expect(
      formatCiSummaryPlainText({
        status: "failing",
        headline: "❌ CI failing — lint",
        failures: [],
        permissionNote: "Grant Actions: Read for richer digests.",
      }),
    ).toBe(["❌ CI failing — lint", "", "Grant Actions: Read for richer digests."].join("\n"));
    expect(
      formatCiSummaryPlainText({
        status: "passing",
        headline: "✅ All CI is passing",
        failures: [],
        permissionNote: "   \n\t  ",
      }),
    ).toBe("✅ All CI is passing");
  });

  it("renders a passing headline with markers", () => {
    const summary: CiSummary = {
      status: "passing",
      headline: "✅ All CI is passing",
      failures: [],
    };
    const html = renderCiSummaryCell(summary);
    expect(html).toContain("All CI is passing");
    expect(html.startsWith(CI_SUMMARY_CELL_START)).toBe(true);
    expect(html.endsWith(CI_SUMMARY_CELL_END)).toBe(true);
    expect(shouldRenderCiSummaryRow(summary)).toBe(true);
  });

  it("renders unavailable permission rows and includes seeded none", () => {
    expect(
      shouldRenderCiSummaryRow({
        status: "unavailable",
        headline: "Grant Checks to Read",
        failures: [],
      }),
    ).toBe(true);
    expect(shouldRenderCiSummaryRow({ status: "none", headline: "x", failures: [] })).toBe(true);
    expect(shouldIncludeCiInAgentFixPrompt({ status: "none", headline: "x", failures: [] })).toBe(
      false,
    );
    expect(shouldRenderCiSummaryRow(null)).toBe(false);
  });

  it("renders an Actions permission note under failing digests", () => {
    const html = renderCiSummaryCell({
      status: "failing",
      headline: "❌ CI failing — lint",
      failures: [
        {
          name: "lint",
          reason: "Format issues found",
          fixHint: "Run oxfmt and re-push.",
        },
      ],
      permissionNote:
        "CI failed, but PR Agent can't download the job logs. Set Actions to Read on the GitHub App so the next summary can explain what broke.",
    });
    expect(html).toContain("Format issues found");
    expect(html).toContain("Actions to Read");
    expect(html).toContain("<em>");
  });

  it("renders failure digests with fix hints", () => {
    const html = renderCiSummaryCell({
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
    });
    expect(html).toContain("CI failing");
    expect(html).toContain('href="https://example.com/lint"');
    expect(html).toContain("Unexpected any");
    expect(html).toContain("<em>");
    expect(html).toContain("re-push");
  });

  it("renders failure names with strong tags when url is missing", () => {
    const html = renderCiSummaryCell({
      status: "failing",
      headline: "❌ CI failing — lint",
      failures: [
        {
          name: "lint",
          reason: "src/foo.ts:12 — Unexpected any",
          fixHint: "Fix the reported lint/format findings locally, then re-push.",
        },
      ],
    });
    expect(html).toContain("<strong>lint</strong>");
    expect(html).not.toContain("href=");
  });

  it("stamps head, version, and format into the CI marker", () => {
    const head = "d".repeat(40);
    const cell = renderCiSummaryCell(
      { status: "passing", headline: "✅ All CI is passing", failures: [] },
      head,
      3,
    );
    expect(cell).toContain(`head=${head}`);
    expect(cell).toContain("v=3");
    expect(cell).toContain(`fmt=${CI_PROJECTION_FORMAT}`);
    expect(
      cell.startsWith(`<!-- pr-agent:ci-summary head=${head} v=3 fmt=${CI_PROJECTION_FORMAT} -->`),
    ).toBe(true);
    expect(parseCiSummaryMarker(cell)?.head).toBe(head);
    expect(parseCiSummaryMarkerVersion(cell)).toBe(3);
    expect(parseCiSummaryMarker(cell)?.format).toBe(CI_PROJECTION_FORMAT);
    expect(
      parseCiSummaryMarker(renderCiSummaryCell({ status: "passing", headline: "x", failures: [] }))
        ?.head,
    ).toBeNull();
  });

  it("treats a missing v as older than any stored version", () => {
    const head = "e".repeat(40);
    const body = `| CI | ${renderCiSummaryCell(
      { status: "pending", headline: "⏳ CI still running", failures: [] },
      head,
    )} |`;
    expect(parseCiSummaryMarkerVersion(body)).toBe(0);
    const next = renderCiSummaryCell(
      { status: "passing", headline: "✅ All CI is passing", failures: [] },
      head,
      2,
    );
    const patched = applyCiProjectionBodyUpdate(body, next, head, 2);
    expect(patched?.kind).toBe("updated");
    expect(patched?.body).toContain("All CI is passing");
    expect(patched?.body).toContain("v=2");
    expect(patched?.body).not.toContain("still running");
  });

  it("does not replace a newer or equal marker version", () => {
    const head = "f".repeat(40);
    const body = `| CI | ${renderCiSummaryCell(
      { status: "passing", headline: "✅ All CI is passing", failures: [] },
      head,
      4,
    )} |`;
    const older = renderCiSummaryCell(
      { status: "pending", headline: "⏳ CI still running", failures: [] },
      head,
      3,
    );
    expect(applyCiProjectionBodyUpdate(body, older, head, 3)).toBeNull();
    expect(applyCiProjectionBodyUpdate(body, older, head, 4)).toEqual({ body, kind: "current" });
  });

  it("does not replace a cell for a different head", () => {
    const oldHead = "a".repeat(40);
    const newHead = "b".repeat(40);
    const body = `| CI | ${renderCiSummaryCell(
      { status: "failing", headline: "❌ CI failing — lint", failures: [] },
      oldHead,
      1,
    )} |`;
    const next = renderCiSummaryCell(
      { status: "passing", headline: "✅ All CI is passing", failures: [] },
      newHead,
      2,
    );
    expect(applyCiProjectionBodyUpdate(body, next, newHead, 2)).toBeNull();
  });

  it("does not preserve an old verification failure block unless the next cell includes it", () => {
    const head = "g".repeat(40);
    const failure = renderVerificationFailureBlock();
    const original = [
      "## PR Agent Review",
      "",
      `| CI | ${CI_SUMMARY_CELL_START}⏳ CI still running${failure}${CI_SUMMARY_CELL_END} |`,
    ].join("\n");
    const next = renderCiSummaryCell(
      { status: "passing", headline: "✅ All CI is passing", failures: [] },
      head,
      1,
    );
    const patched = applyCiProjectionBodyUpdate(original, next, head, 1);
    expect(patched?.kind).toBe("updated");
    expect(patched?.body).toContain("All CI is passing");
    expect(patched?.body).not.toContain(VERIFICATION_FAILURE_TEXT);
    expect(patched?.body).not.toContain("still running");

    const withFailure = applyCiProjectionBodyUpdate(
      original,
      `${next.slice(0, -CI_SUMMARY_CELL_END.length)}${failure}${CI_SUMMARY_CELL_END}`,
      head,
      1,
    );
    expect(withFailure?.body).toContain(VERIFICATION_FAILURE_TEXT);
  });

  it("upgrades equal-revision legacy markers once and rejects lower revisions", () => {
    const head = "h".repeat(40);
    const legacyCell = `<!-- pr-agent:ci-summary head=${head} v=2 -->⏳ Waiting for CI<!-- /pr-agent:ci-summary -->`;
    const body = [
      "## PR Agent Review",
      "",
      "> [!NOTE]",
      "> No findings, ready to merge. CI is pending. All specialists ran with full coverage.",
      "",
      `| CI | ${legacyCell} |`,
      "",
      `Identical text elsewhere: CI is pending`,
    ].join("\n");
    const next = renderCiSummaryCell(
      { status: "none", headline: "No CI checks on this head", failures: [] },
      head,
      2,
    );
    const phrase = formatReviewActionLineCiStatus({
      status: "none",
      headline: "No CI checks on this head",
      failures: [],
    });
    const upgraded = applyCiProjectionBodyUpdate(body, next, head, 2, { actionPhrase: phrase });
    expect(upgraded?.kind).toBe("updated");
    expect(upgraded?.body).toContain("No CI checks on this head");
    expect(upgraded?.body).toContain(renderCiActionPhrase(phrase));
    expect(upgraded?.body).not.toContain("⏳ Waiting for CI");
    expect(upgraded?.body).toContain("Identical text elsewhere: CI is pending");

    const current = applyCiProjectionBodyUpdate(upgraded!.body, next, head, 2, {
      actionPhrase: phrase,
    });
    expect(current?.kind).toBe("current");

    expect(
      applyCiProjectionBodyUpdate(upgraded!.body, next, head, 1, { actionPhrase: phrase }),
    ).toBeNull();
  });

  it("updates cell and action phrase together on a greater revision", () => {
    const head = "i".repeat(40);
    const body = [
      "## PR Agent Review",
      "",
      "> [!NOTE]",
      `> No findings, ready to merge. ${renderCiActionPhrase("CI is pending")}. All specialists ran with full coverage.`,
      "",
      `| CI | ${renderCiSummaryCell({ status: "pending", headline: "⏳ Waiting for CI", failures: [] }, head, 1)} |`,
    ].join("\n");
    const next = renderCiSummaryCell(
      { status: "none", headline: "No CI checks on this head", failures: [] },
      head,
      2,
    );
    const patched = applyCiProjectionBodyUpdate(body, next, head, 2, {
      actionPhrase: "No CI checks ran on this head",
    });
    expect(patched?.kind).toBe("updated");
    expect(patched?.body).toContain("No CI checks on this head");
    expect(patched?.body).toContain(renderCiActionPhrase("No CI checks ran on this head"));
    expect(patched?.body).not.toContain("Waiting for CI");
    expect(patched?.body).not.toContain(">No findings, ready to merge. CI is pending.");
  });

  it("skips a pending cell rewrite when only the marker version changes", () => {
    const head = "j".repeat(40);
    const pending: CiSummary = {
      status: "pending",
      headline: "⏳ CI still running",
      failures: [],
    };
    const body = [
      "## PR Agent Review",
      "",
      `| CI | ${renderCiSummaryCell(pending, head, 2)} |`,
    ].join("\n");
    const next = renderCiSummaryCell(pending, head, 3);
    expect(applyCiProjectionBodyUpdate(body, next, head, 3)).toEqual({ body, kind: "current" });
  });

  it("updates a pending cell when its visible summary changes", () => {
    const head = "k".repeat(40);
    const body = `| CI | ${renderCiSummaryCell(
      { status: "pending", headline: "⏳ CI still running", failures: [] },
      head,
      2,
    )} |`;
    const next = renderCiSummaryCell(
      { status: "passing", headline: "✅ All CI is passing", failures: [] },
      head,
      3,
    );
    const patched = applyCiProjectionBodyUpdate(body, next, head, 3);
    expect(patched?.kind).toBe("updated");
    expect(patched?.body).toContain("All CI is passing");
    expect(patched?.body).toContain("v=3");
  });

  it("updates when only the action phrase changes despite an equal cell", () => {
    const head = "m".repeat(40);
    const cell = renderCiSummaryCell(
      { status: "pending", headline: "⏳ CI still running", failures: [] },
      head,
      2,
    );
    const body = [
      "## PR Agent Review",
      "",
      `> [!NOTE]`,
      `> No findings, ready to merge. ${renderCiActionPhrase("CI is pending")}. All specialists ran with full coverage.`,
      "",
      `| CI | ${cell} |`,
    ].join("\n");
    const next = renderCiSummaryCell(
      { status: "pending", headline: "⏳ CI still running", failures: [] },
      head,
      3,
    );
    const patched = applyCiProjectionBodyUpdate(body, next, head, 3, {
      actionPhrase: "CI is passing",
    });
    expect(patched?.kind).toBe("updated");
    expect(patched?.body).toContain(renderCiActionPhrase("CI is passing"));
  });

  it("returns null when CI cell markers are missing", () => {
    const body = "## PR Agent Review\n\nNo CI cell here.\n";
    expect(parseCiSummaryMarker(body)).toBeNull();
    expect(
      applyCiProjectionBodyUpdate(
        body,
        renderCiSummaryCell({ status: "passing", headline: "✅ All CI is passing", failures: [] }),
        "abc",
        1,
      ),
    ).toBeNull();
  });

  it("prevents String.replace $ expansion, strips unsafe CI URLs, and enforces REVIEW_CI_SUMMARY_MAX_FAILURES", () => {
    const head = "a".repeat(40);
    const initial = [
      "PREFIX",
      renderCiSummaryCell({ status: "pending", headline: "Pending", failures: [] }, head, 1),
      "SUFFIX-SENTINEL",
    ].join("\n");
    const maliciousCell = renderCiSummaryCell(
      {
        status: "failing",
        headline: "Failed on $' and $& and $$",
        failures: [
          {
            name: "check $' $& $$",
            reason: "bad $' output",
            fixHint: "run $$cmd",
            url: "javascript:alert(1)",
          },
        ],
      },
      head,
      2,
    );
    expect(maliciousCell).not.toContain("javascript:");
    const updated = applyCiProjectionBodyUpdate(initial, maliciousCell, head, 2);
    expect(updated?.kind).toBe("updated");
    expect(updated?.body.match(/SUFFIX-SENTINEL/g)).toHaveLength(1);
    expect(updated?.body).toContain("check $' $&amp; $$");

    const manyChecks = Array.from({ length: REVIEW_CI_SUMMARY_MAX_FAILURES + 10 }, (_, idx) => ({
      key: `check_run\njob-${idx}`,
      name: `job-${idx}`,
      failing: true,
      url: "https://ci.example.com/job",
    }));
    const merged = mergeCiSummaryWithFacts(
      { status: "failing", checks: manyChecks, condensedLogs: "" },
      { headline: "Many failures", failures: [] },
    );
    expect(merged.failures).toHaveLength(REVIEW_CI_SUMMARY_MAX_FAILURES);
  });
});
