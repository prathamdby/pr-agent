/**
 * A cached PR diff licenses inline review only on lines visible on the right.
 * Placement keeps findings in report order and spends the inline budget on
 * the winning distinct findings, not on their position in the report.
 *
 * ```ts
 * parseCommentableRightLineRanges("@@ -0,0 +3 @@\n+++ text") // → [[3, 3]]
 * resolveInlineAnchorLine(index, "new.ts", 9, 3) // → 3 when 3 is the first visible line
 * applyInlineCommentCap(placements, 0) // → all rows retained, no inline posts
 * ```
 *
 * `+++` is metadata before a hunk but an added source line within it. The
 * hunk's right count gives that context a finite extent. A partial patch
 * can prove a visible prefix, not lines added beyond the extent. GitHub
 * renames anchor under the current filename. `test/reviewDiffIndex.test.ts`
 * specifies empty context, prefix recovery and first-write cache semantics.
 * `test/reviewDiffPlacement.test.ts` and TASK-3 specify severity, summary
 * fallback, priority and distinct inline slots.
 *
 * The model expands declarative hunks into numbered right-side lines before
 * the driver renders patches. It predicts cache contents and anchor results
 * after every ingestion, including a replay. Placement independently ranks
 * eligible rows and compares every row before and after applying the cap.
 *
 * The parser reads patches for a single file, not a multi-file Git diff.
 * Placement key uniqueness is limited to non-colon paths: persisted retry
 * identities depend on its existing colon-delimited encoding. No GitHub
 * comment submission or policy filtering is performed here.
 */

import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import {
  createCachedPrDiffIndex,
  ingestListPullRequestFilesResult,
  parseCommentableRightLineRanges,
  resolveInlineAnchorLine,
  type CommentableRightLineRanges,
  type ListPullRequestFilesToolResult,
} from "../src/prWorkspace/reviewDiffIndex.ts";
import {
  applyInlineCommentCap,
  planInlinePlacements,
  reviewFindingPlacementKey,
} from "../src/review/placement/reviewDiffPlacement.ts";
import type { ReviewFinding } from "../src/review/reviewSchema.ts";

type Generated<A> = A extends fc.Arbitrary<infer T> ? T : never;

const shapes = [
  "mixed",
  "source header lookalike",
  "multiple hunks",
  "descending hunks",
  "adjacent hunks",
  "rename",
  "binary",
  "empty",
  "announced omission",
  "deletion only",
  "excess context",
  "excess addition",
  "partial prefix",
  "truncated trailing newline",
  "malformed hunk",
  "invalid count header",
  "invalid right start",
  "maximal right count",
  "zero count before valid hunk",
  "backslash row before addition",
  "blank row before next hunk",
  "excess line before next hunk",
  "single offset hunk",
] as const;
const paths = ["old.ts", "new.ts", "__proto__", "b.ts"] as const;
const diffHistories = fc.record({
  start: fc.integer({ min: 1, max: 50 }),
  shape: fc.constantFrom(...shapes),
  truncated: fc.boolean(),
});
type DiffHistory = Generated<typeof diffHistories>;
type Hunk = {
  start: number;
  rows: readonly string[];
  visible: number;
  rightCount?: number;
  header?: string;
};

function diffFixture({ start, shape }: DiffHistory) {
  const filename = shape === "rename" ? "new.ts" : "__proto__";
  const prefix =
    shape === "rename"
      ? ["rename from old.ts", "rename to new.ts", "--- a/old.ts", "+++ b/new.ts"]
      : [];
  const normal: Hunk = { start, rows: ["+one"], visible: 1 };
  const hunks: Hunk[] = {
    mixed: [
      {
        start,
        rows: [" context", "-removed", "", "+end", "\\ No newline at end of file"],
        visible: 3,
      },
    ],
    "source header lookalike": [
      { start, rows: ["--- old content", "+++ source", "+next"], visible: 2 },
    ],
    "multiple hunks": [normal, { ...normal, start: start + 3 }],
    "descending hunks": [{ ...normal, start: start + 3 }, normal],
    "adjacent hunks": [normal, { ...normal, start: start + 1 }],
    rename: [normal],
    binary: [],
    empty: [],
    "announced omission": [normal],
    "deletion only": [
      { start, rows: ["-one", "-two", "\\ No newline at end of file"], visible: 0 },
    ],
    "excess context": [{ start, rows: ["+one", " extra"], visible: 1 }],
    "excess addition": [{ start, rows: ["+one", "+extra"], visible: 1 }],
    "partial prefix": [
      { start, rows: ["+one", "*unknown", "+unproven"], visible: 1, rightCount: 3 },
    ],
    "truncated trailing newline": [{ start, rows: ["+one"], visible: 1, rightCount: 3 }],
    "malformed hunk": [normal],
    "invalid count header": [
      { start, rows: ["+one"], visible: 0, header: `@@ -1,0 +${start},x @@` },
    ],
    "invalid right start": [{ start, rows: ["+one"], visible: 0, header: "@@ -1,0 +0,1 @@" }],
    "maximal right count": [
      { start: 1, rows: ["+one"], visible: 1, header: "@@ -1,0 +1,9007199254740991 @@" },
    ],
    "zero count before valid hunk": [
      { start, rows: [], visible: 0, header: "@@ -1,0 +0,0 @@" },
      normal,
    ],
    "backslash row before addition": [
      { start, rows: ["\\ No newline at end of file", "+one"], visible: 1 },
    ],
    "blank row before next hunk": [
      { start, rows: ["+one", ""], visible: 1, rightCount: 1 },
      { ...normal, start: start + 10 },
    ],
    "excess line before next hunk": [
      { start, rows: ["+one", "+extra"], visible: 1, rightCount: 1 },
      { ...normal, start: start + 10, visible: 0, rightCount: 1 },
    ],
    "single offset hunk": [{ ...normal, start: start + 3 }],
  }[shape];
  return { filename, prefix, hunks, patchOmitted: shape === "announced omission" };
}

function fixturePatch(plan: DiffHistory) {
  const { prefix, hunks } = diffFixture(plan);
  if (plan.shape === "binary") return "Binary files a/data and b/data differ";
  const rows = hunks.flatMap(({ start, rows: hunkRows, visible, rightCount = visible, header }) => {
    const leftCount = hunkRows.filter(
      (row) => row === "" || row.startsWith("-") || row.startsWith(" "),
    ).length;
    return [
      header ??
        `@@ -${leftCount ? start : start - 1},${leftCount} +${start}${rightCount === 1 ? "" : `,${rightCount}`} @@`,
      ...hunkRows,
    ];
  });
  if (plan.shape === "malformed hunk") rows.push("@@ garbage @@", "+unproven");
  const lines = [...prefix, ...rows];
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

function coalesce(lines: readonly number[]) {
  const ranges: CommentableRightLineRanges = [];
  for (const line of lines) {
    const last = ranges.at(-1);
    if (last && last[1] + 1 === line) last[1] = line;
    else ranges.push([line, line]);
  }
  return ranges;
}

function anchorQueries(start: number) {
  return [
    [start, start],
    [start + 3, start - 1],
    [start + 1, start + 2],
    [start + 4, 1_000_000_000],
    [start + 3, start + 3],
    [NaN, start + 3],
    [start - 0.5, start + 3],
    [start, Infinity],
    [0, start],
  ] as const;
}

const diffLaw = "anchors require proven RIGHT lines";

oracleProperty({
  id: "review-diff-right-line-provenance",
  owns: [
    "src/prWorkspace/reviewDiffIndex.ts#parseCommentableRightLineRanges",
    "src/prWorkspace/reviewDiffIndex.ts#createCachedPrDiffIndex",
    "src/prWorkspace/reviewDiffIndex.ts#ingestListPullRequestFilesResult",
    "src/prWorkspace/reviewDiffIndex.ts#resolveInlineAnchorLine",
  ],
  law: {
    statement:
      "For every cached single-file patch prefix, only visible right lines are commentable, and every anchor is the first such line in the requested valid span.",
    authority:
      "TASK-3 diff law; test/reviewDiffIndex.test.ts covers right lines, replay, incomplete patches, and rename metadata.",
    limits:
      "One file per patch; accepts partial visible hunks and blank context as in the existing API; expected anchors require positive safe-integer endpoints.",
  },
  histories: {
    arbitrary: diffHistories,
    runs: 100,
    bases: 2,
    fixedSeeds: [12132026],
    states: shapes,
    constructed: shapes.map((shape) => ({
      name: shape,
      enters: [shape],
      build: (base: DiffHistory) => ({ ...base, shape }),
    })),
  },
  model: (plan) => {
    const { filename, hunks, patchOmitted } = diffFixture(plan);
    const lines = hunks.flatMap(({ start, visible }) =>
      Array.from({ length: visible }, (_, i) => start + i),
    );
    const parsed = coalesce(lines);
    const diffFiles = new Map();
    const snapshot = (ingested: boolean, truncated: boolean) => ({
      ingested,
      truncated,
      files: [...diffFiles],
      anchors: paths.map((path) =>
        anchorQueries(plan.start).map(([a, b]) => {
          if (
            !diffFiles.has(path) ||
            path !== filename ||
            patchOmitted ||
            ![a, b].every((line) => Number.isSafeInteger(line) && line > 0)
          )
            return null;
          return (
            lines
              .toSorted((x, y) => x - y)
              .find((line) => line >= Math.min(a, b) && line <= Math.max(a, b)) ?? null
          );
        }),
      ),
    });
    const initial = {
      ingested: false,
      truncated: false,
      files: [],
      anchors: paths.map(() => anchorQueries(plan.start).map(() => null)),
    };
    const first = snapshot(true, false);
    // Entries keep their first receipt; truncation is sticky across later reads.
    diffFiles.set(filename, {
      patchOmitted: patchOmitted || plan.shape === "empty",
      commentableRightLineRanges: patchOmitted ? [] : parsed,
      additions: 7,
      deletions: 0,
    });
    const second = snapshot(true, plan.truncated);
    diffFiles.set("b.ts", {
      patchOmitted: true,
      commentableRightLineRanges: [],
      additions: 0,
      deletions: 2,
    });
    const third = snapshot(true, plan.truncated);
    return {
      parsed,
      observations: [initial, first, second, third],
      errors: [null, null, null, null, null, null, null, null],
    };
  },
  driver: (plan, observe) => {
    const { filename, patchOmitted } = diffFixture(plan);
    const patch = fixturePatch(plan);
    const errors: (string | null)[] = [];
    const capture = (run: () => unknown) => {
      try {
        const value = run();
        errors.push(null);
        return value;
      } catch (error) {
        errors.push(error instanceof Error ? error.name : "thrown");
        return undefined;
      }
    };
    observe("parsed", capture(() => parseCommentableRightLineRanges(patch)) ?? []);
    const queries = (index?: ReturnType<typeof createCachedPrDiffIndex>) =>
      paths.map((path) =>
        anchorQueries(plan.start).map(([a, b]) => resolveInlineAnchorLine(index, path, a, b)),
      );
    const index = createCachedPrDiffIndex();
    const ingestions: ListPullRequestFilesToolResult[] = [
      {},
      { truncated: plan.truncated, files: [{ filename, patch, patchOmitted, additions: 7 }] },
      {
        truncated: false,
        files: [
          { filename, patch: "@@ -1 +1 @@\n+replacement" },
          { filename: "b.ts", deletions: 2 },
        ],
      },
    ];
    const snapshot = () =>
      capture(() => ({
        ingested: index.listPullRequestFilesIngested,
        truncated: index.truncated,
        files: [...index.files],
        anchors: queries(index),
      })) ?? { thrown: errors.at(-1) ?? "thrown" };
    const observations = [
      snapshot(),
      ...ingestions.map((entry) => {
        capture(() => ingestListPullRequestFilesResult(index, entry));
        return snapshot();
      }),
    ];
    observe("ingestion checkpoints", observations);
    observe("errors", errors);
    observe("reach", plan.shape);
  },
  check: (_plan, trace, expected) =>
    differs(
      "parsed",
      diffLaw,
      trace.find((entry) => entry.checkpoint === "parsed")?.value,
      expected.parsed,
    ) ??
    differs(
      "ingestion checkpoints",
      diffLaw,
      trace.find((entry) => entry.checkpoint === "ingestion checkpoints")?.value,
      expected.observations,
    ) ??
    differs(
      "errors",
      diffLaw,
      trace.find((entry) => entry.checkpoint === "errors")?.value,
      expected.errors,
    ) ??
    pass,
  calibrations: [
    {
      name: "parser drains a line outside the hunk",
      law: diffLaw,
      history: { constructed: "excess addition" },
      corrupt: (trace, { start }) =>
        trace.map((entry) =>
          entry.checkpoint === "parsed" ? { ...entry, value: [[start, start + 1]] } : entry,
        ),
    },
  ],
});

const severityOrder = ["P0", "P1", "P2", "P3"] as const;
const rowHistory = fc.record({
  file: fc.constantFrom("a.ts", "b.ts", "missing.ts"),
  startLine: fc.integer({ min: 1, max: 5 }),
  severity: fc.constantFrom(...severityOrder),
  title: fc.constantFrom("a", "b", "c:12"),
});
const placementHistories = fc.record({
  rows: fc.array(rowHistory, { minLength: 1, maxLength: 14 }),
  cap: fc.oneof(
    fc.integer({ min: -2, max: 15 }),
    fc.constant(1.5),
    fc.constant(NaN),
    fc.constant(Infinity),
  ),
  hasIndex: fc.boolean(),
});
type PlacementHistory = Generated<typeof placementHistories>;
const placementLaw = "inline budget preserves distinct priority";
const placedA = { file: "b.ts", startLine: 3, severity: "P2", title: "a" } as const;
const placedB = { file: "a.ts", startLine: 2, severity: "P1", title: "b" } as const;

function findingsFor({ rows }: PlacementHistory) {
  return rows.map((row, i) => ({
    ...row,
    endLine: row.startLine + 1,
    detail: `context ${i}`,
    fixPrompt: "Fix it.",
  }));
}

function placementTuple({ file, startLine, endLine, severity, title }: ReviewFinding) {
  return [file, startLine, endLine, severity, title];
}

function placementGroups(
  findings: readonly ReviewFinding[],
  keyOf: (finding: ReviewFinding) => string,
) {
  const keys = findings.map(keyOf);
  return keys.map((key) => keys.indexOf(key));
}

oracleProperty({
  id: "review-diff-placement-budget",
  owns: [
    "src/review/placement/reviewDiffPlacement.ts#planInlinePlacements",
    "src/review/placement/reviewDiffPlacement.ts#applyInlineCommentCap",
    "src/review/placement/reviewDiffPlacement.ts#reviewFindingPlacementKey",
  ],
  law: {
    statement:
      "For every batch of findings, only proven anchors may be inline, and the inline budget selects the highest-priority distinct placement keys without losing or reordering report rows.",
    authority:
      "TASK-3 placement law; test/reviewDiffPlacement.test.ts specifies unanchored summary fallback and highest-priority selection.",
    limits:
      "Uses ASCII non-colon paths because persisted retry identities depend on the legacy colon delimiter. Details and fix prompts do not affect placement identity. A budget that is not a non-negative safe integer, including a fraction, Infinity or NaN, admits no inline rows; the production cap is a fixed 50, not an unbounded setting.",
  },
  histories: {
    arbitrary: placementHistories,
    runs: 100,
    bases: 2,
    fixedSeeds: [12132026],
    states: [
      "overflow",
      "duplicate",
      "zero",
      "absent index",
      "invalid budget",
      "positive fraction",
      "unbounded budget",
      "unanchored",
    ],
    constructed: [
      {
        name: "highest priority beats input order",
        enters: ["overflow"],
        build: () => ({ rows: [placedA, placedB], hasIndex: true, cap: 1 }),
      },
      {
        name: "repeated key leaves one inline slot",
        enters: ["duplicate"],
        build: () => ({ rows: [placedA, placedA, placedB], hasIndex: true, cap: 3 }),
      },
      {
        name: "no inline slots",
        enters: ["zero"],
        build: () => ({ rows: [placedA], hasIndex: true, cap: 0 }),
      },
      {
        name: "no inventory means summary",
        enters: ["absent index"],
        build: () => ({ rows: [placedA], hasIndex: false, cap: 1 }),
      },
      {
        name: "negative budget means summary",
        enters: ["invalid budget"],
        build: () => ({ rows: [placedA, placedB], hasIndex: true, cap: -1 }),
      },
      {
        name: "fractional budget is not a slot count",
        enters: ["invalid budget", "positive fraction"],
        build: () => ({ rows: [placedA, placedB], hasIndex: true, cap: 1.5 }),
      },
      {
        name: "infinite budget is not a slot count",
        enters: ["invalid budget", "unbounded budget"],
        build: () => ({ rows: [placedA, placedB], hasIndex: true, cap: Infinity }),
      },
      {
        name: "known gap and missing file stay summary",
        enters: ["unanchored"],
        build: () => ({
          rows: [
            { ...placedA, startLine: 4 },
            { ...placedA, file: "missing.ts" },
          ],
          hasIndex: true,
          cap: 2,
        }),
      },
    ],
  },
  model: (plan) => {
    const findings = findingsFor(plan);
    const groups = placementGroups(findings, (finding) => JSON.stringify(placementTuple(finding)));
    const planned = findings.map((finding) => {
      const numbered = plan.hasIndex && finding.file !== "missing.ts" ? [2, 3] : [];
      const inlineLine =
        numbered.find((line) => line >= finding.startLine && line <= finding.endLine) ?? null;
      return { finding, inlineLine, inlinePosted: inlineLine !== null };
    });
    const winners = new Set<number>();
    const priority = planned.map((p, i) => ({ ...p, i })).filter((p) => p.inlinePosted);
    // Select the stable minimum repeatedly; an identity can buy only one slot.
    const earlier = (a: (typeof priority)[number], b: (typeof priority)[number]) =>
      JSON.stringify([
        a.finding.severity,
        ...placementTuple(a.finding).slice(0, 3),
        a.finding.title,
      ]) <
      JSON.stringify([
        b.finding.severity,
        ...placementTuple(b.finding).slice(0, 3),
        b.finding.title,
      ]);
    const budget = Number.isSafeInteger(plan.cap) && plan.cap > 0 ? plan.cap : 0;
    const counted = new Set<number>();
    while (priority.length && winners.size < budget) {
      const best = priority.reduce((winner, candidate) =>
        earlier(candidate, winner) ? candidate : winner,
      );
      priority.splice(priority.indexOf(best), 1);
      if (counted.has(groups[best.i])) continue;
      counted.add(groups[best.i]);
      winners.add(best.i);
    }
    return {
      planned,
      groups,
      capped: {
        placements: planned.map((p, i) => ({ ...p, inlinePosted: winners.has(i) })),
        inlineCommentCapExcluded: planned.filter((p) => p.inlinePosted).length - winners.size,
      },
    };
  },
  driver: (plan, observe) => {
    const findings = findingsFor(plan);
    const index = createCachedPrDiffIndex();
    ingestListPullRequestFilesResult(index, {
      files: ["a.ts", "b.ts"].map((filename) => ({
        filename,
        patch: "@@ -2 +2,2 @@\n context\n+added",
      })),
    });
    const planning = (() => {
      try {
        return { planned: planInlinePlacements(findings, plan.hasIndex ? index : undefined) };
      } catch (error) {
        return { planned: [], thrown: error instanceof Error ? error.name : "thrown" };
      }
    })();
    const planned = planning.planned;
    const groups = placementGroups(findings, reviewFindingPlacementKey);
    observe("planned", "thrown" in planning ? planning : planned);
    observe("keys", groups);
    try {
      observe("capped", applyInlineCommentCap(planned, plan.cap));
    } catch (error) {
      observe("capped", { thrown: error });
    }
    const candidates = planned.filter((p) => p.inlinePosted);
    if (candidates.length > plan.cap && plan.cap > 0 && Number.isSafeInteger(plan.cap))
      observe("reach", "overflow");
    if (groups.some((identity, i) => identity !== i && planned[i]?.inlinePosted))
      observe("reach", "duplicate");
    if (plan.cap === 0) observe("reach", "zero");
    if (!plan.hasIndex) observe("reach", "absent index");
    if (!Number.isSafeInteger(plan.cap) || plan.cap < 0) observe("reach", "invalid budget");
    if (plan.cap === 1.5) observe("reach", "positive fraction");
    if (plan.cap === Infinity) observe("reach", "unbounded budget");
    if (plan.hasIndex && planned.some((p) => p.inlineLine === null)) observe("reach", "unanchored");
  },
  check: (_plan, trace, expected) => {
    const value = (name: string) => trace.find((entry) => entry.checkpoint === name)?.value;
    return (
      differs("planned", placementLaw, value("planned"), expected.planned) ??
      differs("placement-key groups", placementLaw, value("keys"), expected.groups) ??
      differs("capped", placementLaw, value("capped"), expected.capped) ??
      pass
    );
  },
  calibrations: [
    {
      name: "lower priority buys the only inline slot",
      law: placementLaw,
      history: { constructed: "highest priority beats input order" },
      corrupt: (trace, plan) =>
        trace.map((entry) =>
          entry.checkpoint === "capped"
            ? {
                ...entry,
                value: {
                  placements: findingsFor(plan).map((finding, i) => ({
                    finding,
                    inlineLine: finding.startLine,
                    inlinePosted: i === 0,
                  })),
                  inlineCommentCapExcluded: 1,
                },
              }
            : entry,
        ),
    },
  ],
});
