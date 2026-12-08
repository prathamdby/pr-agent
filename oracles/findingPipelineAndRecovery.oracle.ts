/**
 * A review's findings and recovered artifacts must still belong to the
 * evidence, anchors, and identity of the run that will use them.
 *
 * ```ts
 * assertFindingsHaveEvidence(findings, oldLedger, newHead) // → no accepted rows
 * validateReviewPayload({ payload, cachedDiffIndex }) // → known off-diff anchors are rejected
 * withoutObjectionAnswerMarkers(body + renderObjectionAnswerMarker(id, date)) // → body
 * reconcileObservation(continuation) // → reuses the retrieved finding id
 * createReviewArtifactBinding(changedHead, digest).inputFingerprint // → a different fingerprint
 * ```
 *
 * Reading a file on another head proves nothing about the reviewed head.
 * A known invalid anchor is different from unavailable diff data: the
 * latter may retain a finding in the summary, not invent an inline location.
 * The artifact input digest similarly proves context only; work-item and
 * commit identity enters separately in the final binding.
 *
 * `docs/features.md` (Findings and Recovery), the finding pipeline and
 * identity tests, and TASK-3 specify evidence, stable priority, bot-owned
 * identities, overlap questions and recovery invalidation. The models use
 * a read-coverage ledger, priority tuples, marker round-trips, an overlap
 * distance and small transition table, and one-field perturbations of
 * recovery identity. The artifact store's own read and write fences are
 * checked by `reviewArtifactStore.oracle.ts`; this file checks only the
 * binding inputs that select a stored artifact.
 *
 * Derived identity material is NUL-free: persisted retry identities depend
 * on the existing NUL-delimited hash input. These laws do not validate the
 * model's review judgment, network delivery, or database concurrency.
 * Provider API selections are already resolved when passed to the digest.
 */

import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import fc from "fast-check";
import {
  createCachedPrDiffIndex,
  ingestListPullRequestFilesResult,
} from "../src/prWorkspace/reviewDiffIndex.ts";
import type {
  InventoryFinding,
  FindingInventory,
} from "../src/review/findingIdentity/findingInventory.ts";
import {
  commentCarriesObjectionAnswer,
  derivedFindingId,
  isFindingId,
  legacyFindingId,
  mintFindingId,
  parseOwnedFindingMarker,
  parseOwnedFindingRows,
  parseOwnedReceipts,
  renderFindingMarker,
  renderFindingRowMarker,
  renderObjectionAnswerMarker,
  renderReceipt,
  withoutObjectionAnswerMarkers,
  type FindingId,
} from "../src/review/findingIdentity/findingMarker.ts";
import {
  overlaps,
  reconcileObservation,
  type AcceptedThisRun,
  type ObservationRelation,
  type OverlapCandidate,
} from "../src/review/findingIdentity/findingReconcile.ts";
import {
  createEvidenceLedger,
  recordDeliveredFileRead,
} from "../src/review/findings/evidenceLedger.ts";
import { assertFindingsHaveEvidence } from "../src/review/findings/evidenceValidator.ts";
import { compareReviewFindingsBySeverityFileLine } from "../src/review/findings/reviewFindingSort.ts";
import { validateReviewPayload } from "../src/review/findings/reviewFindingValidator.ts";
import { createReviewArtifactBinding } from "../src/review/recovery/reviewArtifacts.ts";
import {
  reviewRecoveryBaseSha,
  reviewRecoveryInputDigest,
  reviewRecoveryModelApis,
} from "../src/review/recovery/reviewRecoveryBinding.ts";
import type { ReviewFinding, ReviewPayload } from "../src/review/reviewSchema.ts";
import { makeTestConfig } from "../test/helpers/config.ts";

type Generated<A> = A extends fc.Arbitrary<infer T> ? T : never;
const priorities = ["P0", "P1", "P2", "P3"] as const;
const seed = 13132026;
const startArb = fc.integer({ min: 2, max: 50 });

function valueAt(trace: readonly Observation[], checkpoint: string) {
  return trace.find((entry) => entry.checkpoint === checkpoint)?.value;
}

function callOrError<T>(call: () => T) {
  try {
    return call();
  } catch (thrown) {
    return { thrown };
  }
}

async function callOrErrorAsync<T>(call: () => Promise<T>) {
  try {
    return await call();
  } catch (thrown) {
    return { thrown };
  }
}

function finding(
  file: string,
  startLine: number,
  endLine = startLine,
  severity: ReviewFinding["severity"] = "P1",
  title = "Broken invariant",
) {
  return {
    file,
    startLine,
    endLine,
    severity,
    title,
    detail: "Read the failing branch.",
    fixPrompt: "Restore the invariant.",
  };
}

const evidenceStates = [
  "same head",
  "previous head",
  "sparse outside",
  "sparse unknown membership",
  "full checkout",
  "no checkout coverage",
  "no options",
] as const;
const evidenceHistories = fc.record({ start: startArb, state: fc.constantFrom(...evidenceStates) });
type EvidenceHistory = Generated<typeof evidenceHistories>;
const evidenceLaw = "evidence covers the reviewed head and full span";

function evidenceFindings(start: number) {
  return [
    finding("./x.ts", start, start + 1),
    finding("x.ts", start + 1, start + 3),
    finding("x.ts", start + 3),
    finding("y.ts", start),
    finding("./z.ts", start),
  ];
}

oracleProperty({
  id: "review-finding-head-evidence",
  owns: ["src/review/findings/evidenceValidator.ts#assertFindingsHaveEvidence"],
  law: {
    statement:
      "For every finding, evidence must cover its complete span on the requested head; an opened path, clamped line or old-head read is insufficient.",
    authority:
      "TASK-3 evidence law; docs/features.md Findings and Recovery; test/findingPipeline.test.ts requires evidence covering the cited lines.",
    limits:
      "One delivered read with a clamped line, one wrong-head read and one open-only path. Sparse absence classifies a rejection, never admits it.",
  },
  histories: {
    arbitrary: evidenceHistories,
    runs: 100,
    bases: 2,
    fixedSeeds: [seed],
    states: evidenceStates,
    constructed: evidenceStates.map((state) => ({
      name: state,
      enters: [state],
      build: (base: EvidenceHistory) => ({ ...base, state }),
    })),
  },
  model: ({ start, state }) => {
    const rows = evidenceFindings(start);
    const segments = new Map([
      [
        "x.ts",
        [
          [start, start + 1],
          [start + 3, start + 3],
        ],
      ],
    ]);
    return [false, true].map((delivered) => {
      const accepted = rows.filter(
        (row) =>
          delivered &&
          state !== "previous head" &&
          segments
            .get(row.file.replace(/^\.\//, ""))
            ?.some(([a, b]) => a <= row.startLine && row.endLine <= b),
      );
      return {
        accepted,
        rejected: rows
          .filter((row) => !accepted.includes(row))
          .map((row) => ({
            finding: row,
            reasonCode:
              row.file === "./z.ts" && state === "sparse outside"
                ? "sparse_path_no_evidence"
                : "no_evidence",
          })),
      };
    });
  },
  driver: ({ start, state }, observe) => {
    const ledger = createEvidenceLedger("head");
    const target = state === "previous head" ? "following-head" : "head";
    const opts = {
      checkoutCoverage:
        state === "no checkout coverage"
          ? undefined
          : {
              mode: state === "full checkout" ? ("full" as const) : ("sparse" as const),
              pathsInCheckout: 2,
              changedFileCount: 3,
              changeSetTruncated: false,
            },
      isPathInCheckout:
        state === "sparse unknown membership"
          ? undefined
          : (path: string) => state !== "sparse outside" || path !== "z.ts",
    };
    const findings = evidenceFindings(start);
    ledger.noteOpened("z.ts");
    ledger.record({
      path: "y.ts",
      startLine: start,
      endLine: start,
      contentHash: "digest",
      headSha: "other",
      tool: "read",
    });
    const admit = () =>
      callOrError(() =>
        assertFindingsHaveEvidence(
          findings,
          ledger,
          target,
          state === "no options" ? undefined : opts,
        ),
      );
    const before = admit();
    recordDeliveredFileRead(ledger, {
      path: "x.ts",
      startLine: start,
      endLine: start + 3,
      clampedLines: [start + 2],
      headSha: ledger.headSha,
      tool: "read",
      content: "one\ntwo\ntrimmed\nfour",
    });
    const after = admit();
    observe("admission", [before, after]);
    observe("reach", state);
  },
  check: (_plan, trace, expected) =>
    differs("admission", evidenceLaw, valueAt(trace, "admission"), expected) ?? pass,
  calibrations: [
    {
      name: "a previous head admits everything",
      law: evidenceLaw,
      history: { constructed: "previous head" },
      corrupt: (trace, { start }) =>
        trace.map((entry) =>
          entry.checkpoint === "admission"
            ? {
                ...entry,
                value: [
                  (entry.value as readonly unknown[])[0],
                  { accepted: evidenceFindings(start), rejected: [] },
                ],
              }
            : entry,
        ),
    },
  ],
});

const validationStates = [
  "known",
  "truncated",
  "zero files",
  "unloaded",
  "no index",
  "disabled",
] as const;
const payloadStates = [
  "clean",
  "blank gate",
  "multiline gate",
  "markup gate",
  "internal gate",
  "internal follow-up",
] as const;
const validationHistories = fc.record({
  start: startArb,
  cache: fc.constantFrom(...validationStates),
  prose: fc.constantFrom(...payloadStates),
  severity: fc.constantFrom(...priorities),
});
type ValidationHistory = Generated<typeof validationHistories>;
const validatorLaw = "known-invalid anchors cannot enter a review payload";
const proseErrors = {
  clean: null,
  "blank gate": "mergeability must be one non-empty line",
  "multiline gate": "mergeability must be a single line",
  "markup gate": "mergeability must be plain text without markdown, HTML, pipes, or backticks",
  "internal gate": "mergeability contains banned public-output phrasing",
  "internal follow-up": "followUps[0] contains banned public-output phrasing",
};

function validationPayload({ start, prose, severity }: ValidationHistory) {
  const mergeability = (
    {
      clean: "The changes are reversible.",
      "blank gate": " \t ",
      "multiline gate": "First line\rsecond line",
      "markup gate": "Table | cell",
      "internal gate": "Check server logs.",
      "internal follow-up": "The changes are reversible.",
    } as const
  )[prose];
  return {
    findings: [
      finding("x.ts", start, start + 1, severity),
      finding("x.ts", start + 7, start + 8, severity),
      finding("missing.ts", start, start, severity),
      finding("omitted.ts", start, start, severity),
      finding("deleted.ts", start, start, severity),
    ],
    mergeability,
    blastRadius: "One file.",
    size: "M",
    followUps: prose === "internal follow-up" ? ["Tooling budget exceeded."] : ["Check behavior."],
  } satisfies ReviewPayload;
}

oracleProperty({
  id: "review-finding-payload-acceptance",
  owns: ["src/review/findings/reviewFindingValidator.ts#validateReviewPayload"],
  law: {
    statement:
      "For every schema-valid payload, clean prose and valid known anchors are required; missing diff information permits summary-only placements but never licenses an inline post.",
    authority:
      "test/reviewFindingValidator.test.ts specifies gate prose, complete vs incomplete caches, aggregation and suggested anchor repairs.",
    limits:
      "Validation occurs after the review schema gate. Disabled anchor enforcement can retain an off-diff summary row.",
  },
  histories: {
    arbitrary: validationHistories,
    runs: 100,
    bases: 2,
    fixedSeeds: [seed],
    states: [...validationStates, ...payloadStates],
    constructed: [
      ...validationStates.map((cache) => ({
        name: `cache ${cache}`,
        enters: [cache],
        build: (base: ValidationHistory) => ({ ...base, cache, prose: "clean" as const }),
      })),
      ...payloadStates.map((prose) => ({
        name: `prose ${prose}`,
        enters: [prose],
        build: (base: ValidationHistory) => ({ ...base, cache: "known" as const, prose }),
      })),
    ],
  },
  model: (plan) => {
    const payload = validationPayload(plan);
    const message = proseErrors[plan.prose];
    if (message) return { ok: false, message, anchorFailures: [] };
    const available = ["known", "truncated", "disabled"].includes(plan.cache);
    const { start } = plan;
    const invalid = {
      known: [1, 2],
      truncated: [1],
      "zero files": [],
      unloaded: [0, 1, 2, 3, 4],
      "no index": [],
      disabled: [],
    }[plan.cache];
    if (invalid.length)
      return {
        ok: false,
        anchorFailures: invalid.map((index) => {
          const row = payload.findings[index];
          return {
            file: row.file,
            startLine: row.startLine,
            endLine: row.endLine,
            index,
            ...(available && row.file === "x.ts" ? { suggestedRanges: [[start, start + 1]] } : {}),
          };
        }),
        hasRepair: true,
      };
    return {
      ok: true,
      placements: payload.findings.map((row, i) => ({
        finding: row,
        inlineLine: available && i === 0 ? start : null,
        inlinePosted: available && i === 0,
      })),
    };
  },
  driver: (plan, observe) => {
    const index = createCachedPrDiffIndex();
    if (plan.cache === "zero files") ingestListPullRequestFilesResult(index, { files: [] });
    if (["known", "truncated", "disabled"].includes(plan.cache)) {
      ingestListPullRequestFilesResult(index, {
        truncated: plan.cache === "truncated",
        files: [
          { filename: "x.ts", patch: `@@ -${plan.start} +${plan.start},2 @@\n context\n+added` },
          { filename: "omitted.ts", patchOmitted: true },
          { filename: "deleted.ts", patch: `@@ -${plan.start} +${plan.start - 1},0 @@\n-deleted` },
        ],
      });
    }
    const result = validateReviewPayload({
      payload: validationPayload(plan),
      cachedDiffIndex: plan.cache === "no index" ? undefined : index,
      enforceInlineAnchorValidation: plan.cache === "disabled" ? false : undefined,
    });
    observe(
      "validation",
      !result.ok && result.anchorFailures.length > 0
        ? {
            ok: false,
            anchorFailures: result.anchorFailures,
            hasRepair:
              result.message.includes("call publish_summary again") &&
              result.anchorFailures.every((failure) =>
                result.message.includes(
                  `findings[${failure.index}] ${failure.file}:${failure.startLine}-${failure.endLine}`,
                ),
              ),
          }
        : result,
    );
    observe("reach", plan.cache);
    observe("reach", plan.prose);
  },
  check: (_plan, trace, expected) =>
    differs("validation", validatorLaw, valueAt(trace, "validation"), expected) ?? pass,
  calibrations: [
    {
      name: "off-diff findings bypass complete-cache validation",
      law: validatorLaw,
      history: { constructed: "cache known" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "validation"
            ? { ...entry, value: { ok: true, placements: [] } }
            : entry,
        ),
    },
  ],
});

// English collation orders non-ASCII letters among ASCII ones; path text is
// never allowed to depend on the process locale.
const priorityPaths = ["a.ts", "Ä.ts", "b.ts", "e\u0301.ts", "é.ts", "z.ts", "Z.ts"] as const;
const orderRow = fc.record({
  severity: fc.constantFrom(...priorities),
  file: fc.constantFrom(...priorityPaths),
  start: fc.integer({ min: 1, max: 5 }),
  span: fc.integer({ min: 0, max: 3 }),
  title: fc.constantFrom("a", "b", "z"),
});
const sortHistories = fc.array(orderRow, { minLength: 2, maxLength: 7 });
type OrderRow = Generated<typeof orderRow>;
const first = { severity: "P1", file: "a.ts", start: 2, span: 1, title: "a" } as const;
const orderLaw = "priority is a total order on placement identities";

function orderedFindings(rows: readonly OrderRow[]) {
  return rows.map((r) => finding(r.file, r.start, r.start + r.span, r.severity, r.title));
}

oracleProperty({
  id: "review-finding-priority",
  owns: ["src/review/findings/reviewFindingSort.ts#compareReviewFindingsBySeverityFileLine"],
  law: {
    statement:
      "For every pair of valid placement identities, severity, file, start, end and title determine deterministic priority regardless of input order.",
    authority: "TASK-3 total sorting mandate and test/reviewDiffPlacement.test.ts severity order.",
    limits:
      "Paths collate with the fixed en locale, then by code unit, and the fixture includes Ä and Z so a process locale would reorder them. Findings with the same placement identity tie regardless of prose detail.",
  },
  histories: {
    arbitrary: sortHistories,
    runs: 100,
    bases: 2,
    fixedSeeds: [seed],
    states: [
      "severity priority",
      "file priority",
      "first line priority",
      "last line priority",
      "title priority",
      "same identity",
      "canonically equivalent paths",
    ],
    constructed: [
      {
        name: "severity outranks file",
        enters: ["severity priority"],
        build: () => [{ ...first, severity: "P0", file: "z.ts" }, first],
      },
      {
        name: "file outranks first line",
        enters: ["file priority"],
        build: () => [{ ...first, file: "b.ts", start: 1 }, first],
      },
      {
        name: "first line outranks last line",
        enters: ["first line priority"],
        build: () => [{ ...first, start: 1, span: 3 }, first],
      },
      {
        name: "last line breaks ties before title",
        enters: ["last line priority"],
        build: () => [
          { ...first, span: 2, title: "a" },
          { ...first, title: "z" },
        ],
      },
      {
        name: "title breaks the final tie",
        enters: ["title priority"],
        build: () => [{ ...first, title: "b" }, first],
      },
      {
        name: "identical keys tie",
        enters: ["same identity"],
        build: () => [first, first],
      },
      {
        name: "different spellings of the same visible path never tie",
        enters: ["file priority", "canonically equivalent paths"],
        build: () => [
          { ...first, file: "é.ts" },
          { ...first, file: "e\u0301.ts" },
        ],
      },
    ],
  },
  model: (rows) => {
    const tuples = rows.map((row) =>
      JSON.stringify([
        row.severity,
        priorityPaths.indexOf(row.file),
        row.start,
        row.start + row.span,
        row.title,
      ]),
    );
    const ordered = [...new Set(tuples)].toSorted();
    return tuples.map((a) => tuples.map((b) => Math.sign(ordered.indexOf(a) - ordered.indexOf(b))));
  },
  driver: (rows, observe) => {
    const findings = orderedFindings(rows);
    observe(
      "pair order",
      findings.map((a) =>
        findings.map((b) => Math.sign(compareReviewFindingsBySeverityFileLine(a, b)) || 0),
      ),
    );
    for (const [i, a] of rows.entries()) {
      for (const b of rows.slice(i + 1)) {
        if (a.file !== b.file && a.file.normalize() === b.file.normalize()) {
          observe("reach", "canonically equivalent paths");
        }
        observe(
          "reach",
          a.severity !== b.severity
            ? "severity priority"
            : a.file !== b.file
              ? "file priority"
              : a.start !== b.start
                ? "first line priority"
                : a.span !== b.span
                  ? "last line priority"
                  : a.title !== b.title
                    ? "title priority"
                    : "same identity",
        );
      }
    }
  },
  check: (_plan, trace, expected) =>
    differs("pair order", orderLaw, valueAt(trace, "pair order"), expected) ?? pass,
  calibrations: [
    {
      name: "tied start line hides distinct findings",
      law: orderLaw,
      history: { constructed: "title breaks the final tie" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "pair order"
            ? {
                ...entry,
                value: [
                  [0, 0],
                  [0, 0],
                ],
              }
            : entry,
        ),
    },
  ],
});

const markerStates = [
  "owned",
  "reply",
  "foreign",
  "multiple markers",
  "reopened",
  "stale version",
  "invalid field",
] as const;
const markerRowLines = ["-", "5", "abc", "0", "01", "-1", "99999999999999999999"] as const;
const markerHistories = fc.record({
  text: fc.constantFrom("plain", "space / π", "[]: # &", "new\nline", "🌱", "% -- >"),
  id: fc.integer({ min: 1, max: 10_000 }),
  mode: fc.constantFrom(...markerStates),
  severity: fc.constantFrom(...priorities),
  rowLine: fc.constantFrom(...markerRowLines),
});
type MarkerHistory = Generated<typeof markerHistories>;
const markerLaw = "markers preserve identity and surrounding prose";

function validRowLine(value: string) {
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}
const bot = "review-bot";
const matchId = (value: unknown, prefix: "f" | "l") =>
  typeof value === "string" && isFindingId(value) && value.startsWith(prefix);
const markerTime = "2026-12-07T12:00:00Z";
const findingIdOf = (n: number) => `f_${String(n).padStart(26, "0")}` as FindingId;

oracleProperty({
  id: "review-finding-marker-identity",
  owns: [
    "src/review/findingIdentity/findingMarker.ts#derivedFindingId",
    "src/review/findingIdentity/findingMarker.ts#legacyFindingId",
    "src/review/findingIdentity/findingMarker.ts#mintFindingId",
    "src/review/findingIdentity/findingMarker.ts#isFindingId",
    "src/review/findingIdentity/findingMarker.ts#renderFindingMarker",
    "src/review/findingIdentity/findingMarker.ts#parseOwnedFindingMarker",
    "src/review/findingIdentity/findingMarker.ts#renderFindingRowMarker",
    "src/review/findingIdentity/findingMarker.ts#parseOwnedFindingRows",
    "src/review/findingIdentity/findingMarker.ts#renderObjectionAnswerMarker",
    "src/review/findingIdentity/findingMarker.ts#withoutObjectionAnswerMarkers",
    "src/review/findingIdentity/findingMarker.ts#commentCarriesObjectionAnswer",
    "src/review/findingIdentity/findingMarker.ts#renderReceipt",
    "src/review/findingIdentity/findingMarker.ts#parseOwnedReceipts",
  ],
  law: {
    statement:
      "For every finding, receipt, and objection marker, trusted round-trips preserve fields, derived and legacy identities are deterministic and separate, and stripping objection answers removes marker text only.",
    authority:
      "docs/features.md Findings and Resolution receipts; test/findingIdentity.test.ts bot ownership, receipt kinds, and finding ID persistence; TASK-3 lossless marker mandate.",
    limits:
      "Historical NUL-joined derivation is checked on NUL-free caller material; only one distinct derived mutation per field is compared. Marker inputs have valid timestamps and short Unicode text. A marker written under another marker version is not owned by this parser.",
  },
  histories: {
    arbitrary: markerHistories,
    runs: 100,
    bases: 2,
    fixedSeeds: [seed],
    states: [...markerStates, "row line present", "row line absent", "invalid row line"],
    constructed: [
      ...markerStates.map((mode) => ({
        name: mode,
        enters: [mode],
        build: (base: MarkerHistory) => ({ ...base, mode }),
      })),
      {
        name: "invalid row line drops the row",
        enters: ["invalid row line"],
        build: (base: MarkerHistory) => ({
          ...base,
          mode: "owned" as const,
          rowLine: "abc" as const,
        }),
      },
      {
        name: "row line present",
        enters: ["row line present"],
        build: (base: MarkerHistory) => ({
          ...base,
          mode: "owned" as const,
          rowLine: "5" as const,
        }),
      },
      {
        name: "reopened row has no line",
        enters: ["row line absent"],
        build: (base: MarkerHistory) => ({
          ...base,
          mode: "reopened" as const,
          rowLine: "-" as const,
        }),
      },
    ],
  },
  model: ({ text, id, mode, severity, rowLine }) => {
    const rowLineValue =
      rowLine === "-" ? null : validRowLine(rowLine) ? Number(rowLine) : undefined;
    const marker = {
      id: findingIdOf(id),
      lens: "tests",
      severity,
      ...(mode === "reopened" ? { reopens: findingIdOf(id + 1) } : {}),
    };
    const fixedId = findingIdOf(id);
    const duplicateId = findingIdOf(id + 1);
    return {
      root: mode === "owned" || mode === "reopened" ? marker : null,
      rows:
        mode === "foreign" || mode === "invalid field" || rowLineValue === undefined
          ? []
          : [
              {
                ...marker,
                path: `src/${text}.ts`,
                line: rowLineValue,
                title: text,
              },
            ],
      idRelations: [true, true, true, true, true, true, true, true],
      minted: true,
      receipts: [
        [{ kind: "fixed", id: fixedId }],
        [{ kind: "duplicate", id: fixedId, canonical: duplicateId }],
        [],
        [],
        [],
        [],
        [],
      ],
      answer: `<!-- pr-agent:objection-answer v=1 c=${id} u=${markerTime} -->`,
      carries: [true, false, false],
      stripped: `${text}\nleft|right\n<!-- unrelated -->${text}`,
    };
  },
  driver: ({ text, id, mode, severity, rowLine }, observe) => {
    const marker = {
      id: findingIdOf(id),
      lens: "tests" as const,
      severity,
      ...(mode === "reopened" ? { reopens: findingIdOf(id + 1) } : {}),
    };
    const authorLogin = mode === "foreign" ? "another-user" : " Review-Bot[bot] ";
    const rendered = renderFindingMarker(marker);
    const owned =
      mode === "stale version"
        ? rendered.replace("v=1 ", "v=0 ")
        : mode === "invalid field"
          ? rendered.replace("lens=tests ", "lens=unknown ")
          : rendered;
    const body = mode === "multiple markers" ? `${owned}\n${owned}` : `visible\n${owned}`;
    const rowLineValue = rowLine === "-" ? null : validRowLine(rowLine) ? Number(rowLine) : 0;
    const renderedRow = renderFindingRowMarker({
      ...marker,
      path: `src/${text}.ts`,
      line: rowLineValue,
      title: text,
    });
    const rowBody =
      mode === "invalid field"
        ? renderedRow.replace("lens=tests ", "lens=unknown ")
        : rowLine === "-" || validRowLine(rowLine)
          ? renderedRow
          : renderedRow.replace(/ line=[^ ]+/, ` line=${rowLine}`);
    const material = [text, String(id)];
    const derived = callOrError(() => derivedFindingId(material));
    const legacy = callOrError(() => legacyFindingId(material.join("\0")));
    const derivedAgain = callOrError(() => derivedFindingId([...material]));
    const legacyAgain = callOrError(() => legacyFindingId(material.join("\0")));
    const derivedNext = callOrError(() => derivedFindingId([...material, "next"]));
    const legacyNext = callOrError(() => legacyFindingId(`${material.join("\0")} next`));
    const minted = callOrError(() => mintFindingId());
    const mintedAgain = callOrError(() => mintFindingId());
    const answer = renderObjectionAnswerMarker(id, markerTime);
    const comment = `${text}\nleft${answer}|${answer}right\n<!-- unrelated -->${text}`;
    const fixedId = findingIdOf(id);
    const duplicateId = findingIdOf(id + 1);
    const receipts = [
      { body: renderReceipt({ kind: "fixed", id: fixedId }), authorLogin: " Review-Bot[bot] " },
      {
        body: renderReceipt({ kind: "duplicate", id: fixedId, canonical: duplicateId }),
        authorLogin: " Review-Bot[bot] ",
      },
      { body: renderReceipt({ kind: "fixed", id: fixedId }), authorLogin: "another-user" },
      { body: `<!-- pr-agent:receipt v=0 kind=fixed id=${fixedId} -->`, authorLogin: bot },
      { body: `<!-- pr-agent:receipt v=1 kind=fixed id=not-an-id -->`, authorLogin: bot },
      { body: `<!-- pr-agent:receipt v=1 kind=duplicate id=${fixedId} -->`, authorLogin: bot },
      {
        body: `<!-- pr-agent:receipt v=1 kind=fixed id=${fixedId} canonical=${duplicateId} -->`,
        authorLogin: bot,
      },
    ].map((receipt) => parseOwnedReceipts([receipt], bot));
    observe("markers", {
      root: parseOwnedFindingMarker({ authorLogin, body, isRoot: mode !== "reply" }, bot),
      rows: parseOwnedFindingRows({ authorLogin, body: `table ${rowBody} end` }, bot),
      idRelations: [
        matchId(derived, "f"),
        matchId(legacy, "l"),
        derived === derivedAgain,
        legacy === legacyAgain,
        derived !== derivedNext,
        legacy !== legacyNext,
        typeof derived === "string" && !isFindingId(`f_I${derived.slice(3)}`),
        typeof legacy === "string" && !isFindingId(`${legacy}0`),
      ],
      minted: matchId(minted, "f") && minted !== mintedAgain,
      receipts,
      answer,
      carries: [
        commentCarriesObjectionAnswer(comment, id, markerTime),
        commentCarriesObjectionAnswer(comment, id + 1, markerTime),
        commentCarriesObjectionAnswer(comment, id, "2026-12-07T13:00:00Z"),
      ],
      stripped: withoutObjectionAnswerMarkers(withoutObjectionAnswerMarkers(comment)),
    });
    observe("reach", mode);
    observe(
      "reach",
      rowLine === "-"
        ? "row line absent"
        : validRowLine(rowLine)
          ? "row line present"
          : "invalid row line",
    );
  },
  check: (_plan, trace, expected) =>
    differs("markers", markerLaw, valueAt(trace, "markers"), expected) ?? pass,
  calibrations: [
    {
      name: "stripping the answer discards unrelated prose",
      law: markerLaw,
      history: { constructed: "owned" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "markers"
            ? {
                ...entry,
                value: { ...(entry.value as object), stripped: "" },
              }
            : entry,
        ),
    },
  ],
});

const candidateStates = [
  "accepted",
  "open",
  "summary",
  "fixed",
  "dismissed",
  "alias",
  "no canonical",
  "empty",
] as const;
const relationStates = [
  "new",
  "continues",
  "distinct_from",
  "uncertain",
  "unknown continues",
  "unknown distinct",
] as const;
const positionStates = [
  "within window",
  "outside window",
  "exact repeat",
  "same location different detail",
  "same end different start",
  "rename",
  "stale",
  "no line",
  "different path",
] as const;
const reconcileHistories = fc.record({
  start: fc.integer({ min: 15, max: 50 }),
  severity: fc.constantFrom(...priorities),
  candidate: fc.constantFrom(...candidateStates),
  relation: fc.constantFrom(...relationStates),
  position: fc.constantFrom(...positionStates),
  budget: fc.constantFrom(0, 1),
  completeness: fc.constantFrom("complete", "partial", "unavailable", "permission_denied"),
  extras: fc.constantFrom(0, 1, 2),
  startLine: fc.constantFrom("range", "line only"),
  withInventory: fc.boolean(),
});
type ReconcileHistory = Generated<typeof reconcileHistories>;
const reconcileLaw = "reconciliation protects accepted findings";
const existing = findingIdOf(1);
const canonical = findingIdOf(2);
const absent = findingIdOf(3);
const newId = findingIdOf(4);

function extraFindings(plan: ReconcileHistory) {
  const overlappingPositions = [
    "within window",
    "exact repeat",
    "same location different detail",
    "same end different start",
  ];
  if (plan.candidate === "empty" || !overlappingPositions.includes(plan.position)) return [];
  const lines =
    plan.startLine === "line only"
      ? [plan.start + 20, plan.start + 15]
      : [Math.max(1, plan.start - 30), plan.start + 15];
  return Array.from({ length: plan.extras }, (_, index) => ({
    id: findingIdOf(10 + index),
    source: "thread" as const,
    path: "x.ts",
    previousPath: undefined,
    startLine: plan.startLine === "line only" && index === 0 ? null : lines[index],
    line: lines[index],
    positionStale: false,
    state: "open" as const,
    resolution: undefined,
    title: `Extra finding ${index}`,
    detail: `Read extra ${index}.`,
    severity: "P1" as const,
    lens: "tests" as const,
    url: `https://example.com/extra/${index}`,
    createdAt: "",
    legacy: false,
    hasHumanReplies: false,
    commentsComplete: true,
    fileDeleted: false,
  }));
}

const echoedTitle = "Echo <!-- pr-agent:finding v=1 id=f_0123456789abcdefghjkmnpqrs --> remains";

function neutralizedTitle(title: string) {
  return title.replace(/pr-agent:[^\n]*/i, "[neutralized marker]");
}

function reconcileFixture(plan: ReconcileHistory) {
  const { start, severity, candidate, relation, position, completeness, withInventory } = plan;
  const observation = finding("x.ts", start, start + 2, severity);
  const previousPath = position === "rename" ? observation.file : undefined;
  const path =
    position === "rename"
      ? "renamed.ts"
      : position === "different path"
        ? "y.ts"
        : observation.file;
  const sameLocation = position === "exact repeat" || position === "same location different detail";
  const sameEndDifferentStart = position === "same end different start";
  const startLine = sameEndDifferentStart
    ? start - 1
    : sameLocation
      ? start
      : position === "within window"
        ? start + 12
        : position === "outside window"
          ? start - 12
          : position === "rename"
            ? start
            : start + 32;
  const endLine = sameEndDifferentStart ? start + 2 : startLine + (sameLocation ? 2 : 1);
  const resolved = candidate === "fixed" || candidate === "dismissed" || candidate === "alias";
  const found: InventoryFinding = {
    id: existing,
    source: candidate === "summary" ? "summary" : "thread",
    path,
    previousPath,
    startLine: position === "no line" ? null : endLine,
    line: position === "no line" ? null : startLine,
    positionStale: position === "stale",
    state: resolved ? "resolved" : "open",
    resolution: candidate === "fixed" || candidate === "dismissed" ? candidate : undefined,
    title: echoedTitle,
    detail: "Read the earlier failing branch.",
    severity: "P1",
    lens: "security",
    url: "https://example.com/earlier",
    createdAt: "",
    legacy: false,
    hasHumanReplies: false,
    commentsComplete: true,
    fileDeleted: false,
  };
  const accepted: AcceptedThisRun = {
    id: existing,
    path,
    startLine,
    endLine,
    title: sameLocation || sameEndDifferentStart ? observation.title : found.title,
    detail:
      position === "exact repeat" || sameEndDifferentStart ? observation.detail : found.detail,
    url: found.url,
  };
  const findings = new Map<FindingId, InventoryFinding>();
  if (
    (candidate !== "accepted" && candidate !== "empty") ||
    (candidate === "accepted" && withInventory)
  )
    findings.set(found.id, found);
  if (candidate === "alias")
    findings.set(canonical, {
      ...found,
      id: canonical,
      state: "open",
      path: "canonical.ts",
      previousPath: undefined,
    });
  for (const extra of extraFindings(plan)) findings.set(extra.id, extra);
  const inventory: FindingInventory = {
    completeness,
    findings,
    sameIdCopies: [],
    canonicalOf: (id) =>
      candidate === "alias" ? canonical : candidate === "no canonical" ? null : id,
  };
  const relationInput: ObservationRelation = {
    new: { kind: "new" },
    continues: { kind: "continues", findingId: existing },
    distinct_from: { kind: "distinct_from", findingIds: [existing], reason: "Separate defect" },
    uncertain: { kind: "uncertain", findingIds: [existing] },
    "unknown continues": { kind: "continues", findingId: absent },
    "unknown distinct": { kind: "distinct_from", findingIds: [absent], reason: "Separate defect" },
  }[relation] as ObservationRelation;
  return {
    observation,
    found,
    accepted,
    inventory,
    relationInput,
    acceptedThisRun: candidate === "accepted" ? [accepted] : [],
  };
}

oracleProperty({
  id: "review-finding-reconciliation",
  owns: [
    "src/review/findingIdentity/findingReconcile.ts#overlaps",
    "src/review/findingIdentity/findingReconcile.ts#reconcileObservation",
  ],
  law: {
    statement:
      "For every observation, same-file overlap is inclusive within ten lines and stale positions remain candidates; unresolved relations cannot create another inline thread.",
    authority:
      "docs/features.md Findings and test/findingIdentity.test.ts observation reconciliation, including nearest candidates and complete-inventory gating.",
    limits:
      "At most one positioned candidate plus one canonical alias. Same-run repeats stay candidates and are answered through the overlap question. Semantic duplication remains a judgment.",
  },
  histories: {
    arbitrary: reconcileHistories,
    runs: 100,
    bases: 2,
    fixedSeeds: [seed],
    states: [
      ...candidateStates,
      ...relationStates,
      ...positionStates,
      "exhausted",
      "incomplete",
      "line only",
    ],
    constructed: [
      ...candidateStates.map((candidate) => ({
        name: `candidate ${candidate}`,
        enters: [candidate],
        build: (base: ReconcileHistory) => ({
          ...base,
          candidate,
          relation: "continues" as const,
          position: "within window" as const,
          completeness: "complete" as const,
          budget: 1 as const,
          startLine: "range" as const,
        }),
      })),
      ...relationStates.map((relation) => ({
        name: `relation ${relation}`,
        enters: [relation],
        build: (base: ReconcileHistory) => ({
          ...base,
          candidate: "accepted" as const,
          relation,
          position: "within window" as const,
          completeness: "complete" as const,
          budget: 1 as const,
          startLine: "range" as const,
        }),
      })),
      ...positionStates.map((position) => ({
        name: `position ${position}`,
        enters: [position],
        build: (base: ReconcileHistory) => ({
          ...base,
          candidate: "open" as const,
          relation: "new" as const,
          position,
          completeness: "complete" as const,
          budget: 1 as const,
          startLine: "range" as const,
        }),
      })),
      {
        name: "distinct answer cannot republish an identical accepted finding",
        enters: ["accepted", "exact repeat", "distinct_from"],
        build: (base: ReconcileHistory) =>
          ({
            ...base,
            candidate: "accepted",
            relation: "distinct_from",
            position: "exact repeat",
            completeness: "complete",
          }) satisfies ReconcileHistory,
      },
      {
        name: "matching title and span with different evidence remains distinct",
        enters: ["accepted", "same location different detail", "distinct_from"],
        build: (base: ReconcileHistory) =>
          ({
            ...base,
            candidate: "accepted",
            relation: "distinct_from",
            position: "same location different detail",
            completeness: "complete",
          }) satisfies ReconcileHistory,
      },
      {
        name: "line-only finding ranks by its line",
        enters: ["line only"],
        build: (base: ReconcileHistory) => ({
          ...base,
          candidate: "open" as const,
          relation: "new" as const,
          position: "within window" as const,
          completeness: "complete" as const,
          extras: 2 as const,
          startLine: "line only" as const,
          budget: 1 as const,
        }),
      },
      {
        name: "unanswered budget exhausted",
        enters: ["exhausted"],
        build: (base: ReconcileHistory) =>
          ({
            ...base,
            candidate: "accepted",
            relation: "new",
            position: "within window",
            completeness: "complete",
            budget: 0,
            startLine: "range",
          }) satisfies ReconcileHistory,
      },
      {
        name: "unavailable inventory cannot create a thread",
        enters: ["incomplete"],
        build: (base: ReconcileHistory) =>
          ({
            ...base,
            candidate: "fixed",
            relation: "continues",
            position: "within window",
            completeness: "partial",
            startLine: "range",
          }) satisfies ReconcileHistory,
      },
    ],
  },
  model: (plan) => {
    const { observation, found, accepted, inventory, acceptedThisRun, relationInput } =
      reconcileFixture(plan);
    const gapOf = (start: number, end: number) =>
      Math.max(0, observation.startLine - end, start - observation.endLine);
    const samePath = [found.path, found.previousPath].includes(observation.file);
    const foundStart = Math.min(found.startLine ?? Infinity, found.line ?? Infinity);
    const foundEnd = Math.max(found.startLine ?? -Infinity, found.line ?? -Infinity);
    const overlapping =
      samePath && (found.positionStale || found.line === null || gapOf(foundStart, foundEnd) <= 10);
    const known = plan.candidate !== "empty";
    const entryOf = (entry: InventoryFinding) => ({
      findingId: entry.id,
      path: entry.path,
      line: entry.line,
      title: neutralizedTitle(entry.title),
      ...(entry.detail != null ? { detail: entry.detail } : {}),
      state: entry.state,
      url: entry.url,
    });
    const acceptedEntry = {
      findingId: accepted.id,
      path: accepted.path,
      line: accepted.startLine,
      title: neutralizedTitle(accepted.title),
      ...(accepted.detail != null ? { detail: accepted.detail } : {}),
      state: "accepted_this_run" as const,
      url: accepted.url,
    };
    const overlapsFinding = (entry: InventoryFinding) => {
      if (entry.path !== observation.file && entry.previousPath !== observation.file) return false;
      if (entry.positionStale || entry.line == null) return true;
      const start = Math.min(entry.startLine ?? entry.line, entry.line);
      const end = Math.max(entry.startLine ?? entry.line, entry.line);
      return observation.startLine <= end + 10 && start <= observation.endLine + 10;
    };
    const inventoryEntries = [...inventory.findings.values()];
    const overlapped = inventoryEntries.filter(overlapsFinding).map(entryOf);
    const knownIds = new Set(overlapped.map((entry) => entry.findingId));
    const acceptedOverlaps =
      accepted.path === observation.file &&
      observation.startLine <= accepted.endLine + 10 &&
      accepted.startLine <= observation.endLine + 10;
    const acceptedInCandidates =
      plan.candidate === "accepted" && !knownIds.has(accepted.id) && acceptedOverlaps;
    if (acceptedInCandidates) knownIds.add(accepted.id);
    const ranked: { entry: OverlapCandidate; gap: number; line: number }[] = [];
    for (const entry of inventoryEntries) {
      if (knownIds.has(entry.id) || entry.state !== "open") continue;
      if (entry.path !== observation.file && entry.previousPath !== observation.file) continue;
      if (entry.positionStale || entry.line == null) continue;
      const start = Math.min(entry.startLine ?? entry.line, entry.line);
      const end = Math.max(entry.startLine ?? entry.line, entry.line);
      ranked.push({
        entry: entryOf(entry),
        gap: gapOf(start, end),
        line: start,
      });
    }
    if (
      plan.candidate === "accepted" &&
      !knownIds.has(accepted.id) &&
      !acceptedOverlaps &&
      accepted.path === observation.file
    ) {
      ranked.push({
        entry: acceptedEntry,
        gap: gapOf(accepted.startLine, accepted.endLine),
        line: accepted.startLine,
      });
    }
    ranked.sort(
      (left, right) =>
        left.gap - right.gap ||
        left.line - right.line ||
        left.entry.findingId.localeCompare(right.entry.findingId),
    );
    const candidates = [
      ...overlapped,
      ...(acceptedInCandidates ? [acceptedEntry] : []),
      ...ranked.slice(0, 4).map((row) => row.entry),
    ];
    const retrieved = candidates.some((entry) => entry.findingId === existing);
    const answered =
      relationInput.kind === "distinct_from" || relationInput.kind === "uncertain"
        ? new Set<FindingId>(relationInput.findingIds)
        : new Set<FindingId>();
    const complete = plan.completeness === "complete";
    const post = { kind: "post_thread", id: newId, relatedLinks: [] as string[] };
    const incomplete = { kind: "summary_only", id: newId, reason: "inventory_incomplete" };
    const reaffirm = (id: FindingId) => ({ kind: "reaffirm", id, severity: observation.severity });
    const continuation = {
      accepted: reaffirm(existing),
      open: reaffirm(existing),
      summary: complete ? { kind: "promote", id: existing } : reaffirm(existing),
      fixed: complete ? { ...post, reopens: existing } : incomplete,
      dismissed: { kind: "suppressed_dismissed", id: existing },
      alias: reaffirm(canonical),
      "no canonical": null,
      empty: null,
    };
    let step: unknown;
    if (relationInput.kind === "continues") {
      if (!known || relationInput.findingId !== existing)
        step = { rejected: `Unknown finding id ${relationInput.findingId}.` };
      else if (!retrieved)
        step = { rejected: `Finding ${existing} does not overlap this observation.` };
      else if (continuation[plan.candidate]) step = { outcome: continuation[plan.candidate] };
      else step = { rejected: `Finding ${existing} has no canonical finding.` };
    } else if (
      relationInput.kind !== "new" &&
      (!known || !relationInput.findingIds.includes(existing))
    ) {
      step = { rejected: `Unknown finding ids ${relationInput.findingIds.join(", ")}.` };
    } else if (!complete) {
      step = { outcome: incomplete };
    } else {
      const unanswered = candidates.filter((entry) => !answered.has(entry.findingId));
      if (unanswered.length > 0) {
        step =
          plan.budget > 0
            ? { question: { candidates: unanswered } }
            : { outcome: { kind: "summary_only", id: newId, reason: "unanswered_overlap" } };
      } else {
        step = {
          outcome: {
            ...post,
            relatedLinks:
              relationInput.kind === "uncertain"
                ? candidates
                    .filter((entry) => answered.has(entry.findingId) && entry.url.length > 0)
                    .map((entry) => entry.url)
                : [],
          },
        };
      }
    }
    return { overlapping, step, accepted: acceptedThisRun };
  },
  driver: (plan, observe) => {
    const { observation, found, inventory, relationInput, acceptedThisRun } =
      reconcileFixture(plan);
    const step = callOrError(() =>
      reconcileObservation({
        observation,
        inventory,
        relation: relationInput,
        acceptedThisRun,
        overlapRoundsLeft: plan.budget,
        mint: () => newId,
      }),
    );
    observe("reconciliation", {
      overlapping: overlaps(observation, found),
      step,
      accepted: acceptedThisRun,
    });
    for (const state of [plan.candidate, plan.relation, plan.position]) observe("reach", state);
    if (plan.startLine === "line only") observe("reach", "line only");
    if ("outcome" in step && step.outcome.kind === "summary_only") {
      observe("reach", step.outcome.reason === "inventory_incomplete" ? "incomplete" : "exhausted");
    }
  },
  check: (_plan, trace, expected) =>
    differs("reconciliation", reconcileLaw, valueAt(trace, "reconciliation"), expected) ?? pass,
  calibrations: [
    {
      name: "continuation posts a second thread",
      law: reconcileLaw,
      history: { constructed: "candidate accepted" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "reconciliation"
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  step: { outcome: { kind: "post_thread", id: newId, relatedLinks: [] } },
                },
              }
            : entry,
        ),
    },
  ],
});

const changes = [
  "same",
  "reordered keys",
  "head",
  "base",
  "missing base",
  "invalid base",
  "source",
  "title",
  "body",
  "trusted context",
  "supplement",
  "diff",
  "model",
  "orchestrator",
  "fallback",
  "role api",
  "review policy",
  "provider budget",
  "code mode",
  "policy provenance",
  "publication capability",
] as const;
const recoveryHistories = fc.record({
  change: fc.constantFrom(...changes),
  provider: fc.constantFrom("default", "mixed"),
  content: fc.string({ unit: "grapheme-ascii", maxLength: 20 }),
});
type RecoveryHistory = Generated<typeof recoveryHistories>;
const recoveryLaw = "mismatched runs cannot reuse a stored binding";
const base = "a".repeat(40);
const otherBase = "b".repeat(64);
const head = "c".repeat(40);
const otherHead = "d".repeat(40);

oracleProperty({
  id: "review-finding-recovery-binding",
  owns: [
    "src/review/recovery/reviewRecoveryBinding.ts#reviewRecoveryBaseSha",
    "src/review/recovery/reviewRecoveryBinding.ts#reviewRecoveryInputDigest",
    "src/review/recovery/reviewRecoveryBinding.ts#reviewRecoveryModelApis",
    "src/review/recovery/reviewArtifacts.ts#createReviewArtifactBinding",
  ],
  law: {
    statement:
      "For every review run, equivalent binding inputs yield the same input fingerprint, a deploy keeps that fingerprint, and changing a bound commit, model selection, or relevant review input changes it.",
    authority:
      "docs/features.md Recovery and test/reviewRecovery.test.ts base policy provenance; TASK-3 recovery binding mandate; docs/agent-work-ops.md § Validated review artifact recovery: a saved brief is reused only when the reviewed commits and settings still match.",
    limits:
      "One input change at a time. Review mode is fixed to review; specialist lens keys and invocation source distinguish outputs. The pinned input digest is a regression pin for the canonical binding encoding, not a judgment about stored rows; the store's read and write fences are owned by reviewArtifactStore.oracle.ts.",
  },
  histories: {
    arbitrary: recoveryHistories,
    runs: 35,
    bases: 2,
    fixedSeeds: [seed],
    states: changes,
    constructed: changes.map((change) => ({
      name: change,
      enters: [change],
      build: (original: RecoveryHistory) => ({ ...original, change }),
    })),
  },
  model: ({ change, provider }) => {
    const comparable = change !== "missing base" && change !== "invalid base";
    const equivalent = change === "same" || change === "reordered keys";
    return {
      baseSha: !comparable ? null : change === "base" ? otherBase : base,
      boundHead: comparable ? (change === "head" ? otherHead : head) : null,
      sameDigest: change === "head" || change === "base" || !comparable || equivalent,
      sameBinding: equivalent,
      fingerprint: "b9097b42ffb395847f9142d229d4b613e2068b9407ebaedba6b42b426c899174",
      apis:
        provider === "default"
          ? {
              orchestrator: "openai-responses",
              specialist: "openai-responses",
              boundPolicyJudge: "openai-responses",
              fallback: null,
            }
          : {
              orchestrator: "anthropic-messages",
              specialist: "openai-responses",
              boundPolicyJudge: "openai-responses",
              fallback: "google-generative-ai",
            },
    };
  },
  driver: async ({ change, provider, content }, observe) => {
    const runIdentity = {
      workItemId: "00000000-0000-4000-8000-000000000012",
      resourceKey: "o/r#1",
      owner: "o",
      repo: "r",
      prNumber: 1,
      installationId: 1,
      mode: "review" as const,
      headSha: head,
      baseSha: base,
    };
    const cfg = makeTestConfig();
    const diff = { first: content, second: "patch" };
    const input = {
      cfg,
      diff,
      trustedInputs: `policy ${content}`,
      source: "auto",
      prTitle: `title ${content}`,
      prBody: null,
      modelApis: { orchestrator: "openai-responses", specialist: "openai-responses" },
      policyProvenance: {
        kind: "ok",
        baseSha: base,
        reason: null,
        blobs: [{ path: ".pr-agent/options.mdc", blobSha: base }],
      },
      effectivePublicationCapabilities: {
        checksWrite: true,
        statusesWrite: false,
        labelsWrite: true,
        reactionsWrite: true,
      },
    };
    const inputs: Partial<
      Record<(typeof changes)[number], Partial<Parameters<typeof reviewRecoveryInputDigest>[0]>>
    > = {
      "reordered keys": { diff: { second: "patch", first: content } },
      source: { source: "slash" },
      title: { prTitle: `changed ${content}` },
      body: { prBody: "body" },
      "trusted context": { trustedInputs: `another policy ${content}` },
      supplement: { userSupplement: "extra context" },
      diff: { diff: { first: `${content}!`, second: "patch" } },
      model: { cfg: makeTestConfig({ models: { model: "gpt-4.1-mini" } }) },
      orchestrator: {
        cfg: makeTestConfig({
          models: { orchestratorProvider: "openai", orchestratorModel: "gpt-4.1" },
        }),
      },
      fallback: {
        cfg: makeTestConfig({ models: { fallbackProvider: "openai", fallbackModel: "gpt-4.1" } }),
      },
      "role api": { modelApis: { ...input.modelApis, specialist: "openai-completions" } },
      "review policy": { cfg: makeTestConfig({ review: { maxInlineComments: 3 } }) },
      "provider budget": { cfg: makeTestConfig({ provider: { retryMax: 10 } }) },
      "code mode": { cfg: makeTestConfig({ codeMode: { executorKind: "worker_threads" } }) },
      "policy provenance": {
        policyProvenance: {
          ...input.policyProvenance,
          blobs: [{ path: ".pr-agent/options.mdc", blobSha: otherHead }],
        },
      },
      "publication capability": {
        effectivePublicationCapabilities: {
          ...input.effectivePublicationCapabilities,
          labelsWrite: false,
        },
      },
    };
    const originalDigest = callOrError(() => reviewRecoveryInputDigest(input));
    const changedDigest = callOrError(() =>
      reviewRecoveryInputDigest({ ...input, ...inputs[change] }),
    );
    const baseSha = callOrError(() =>
      reviewRecoveryBaseSha(
        change === "missing base"
          ? {}
          : {
              base: {
                sha: change === "base" ? otherBase : change === "invalid base" ? "not-a-sha" : base,
              },
            },
      ),
    );
    const boundBaseSha = typeof baseSha === "string" ? baseSha : null;
    const original =
      typeof originalDigest === "string"
        ? createReviewArtifactBinding(runIdentity, originalDigest)
        : null;
    const variant =
      original === null || boundBaseSha === null || typeof changedDigest !== "string"
        ? null
        : createReviewArtifactBinding(
            {
              ...runIdentity,
              baseSha: boundBaseSha,
              headSha: change === "head" ? otherHead : head,
            },
            changedDigest,
          );
    const canonicalDigest = callOrError(() =>
      reviewRecoveryInputDigest({
        cfg: makeTestConfig({
          features: { reviewLabels: "size", commitStatus: false },
          models: {
            provider: "openai",
            model: "gpt-4o-mini",
            orchestratorProvider: "openai",
            orchestratorModel: "gpt-4o",
            fallbackProvider: "anthropic",
            fallbackModel: "claude-sonnet-4-5",
            thinkingCeiling: "high",
            api: "openai-responses",
          },
          provider: { promptTimeoutMs: 300_000, retryMax: 2, maxRetryDelayMs: 60_000 },
          review: {
            specialistTimeoutMs: 900_000,
            testsEvidence: false,
            checkFailSeverity: "P2",
            maxInlineComments: 50,
            maxThreadPublishCalls: 8,
          },
          codeMode: { executorKind: "in_process" },
        }),
        diff: {},
        trustedInputs: "policy",
        source: "auto",
        prTitle: "title",
        prBody: null,
        modelApis: { orchestrator: "openai-responses", specialist: "openai-responses" },
      }),
    );
    const apiCfg =
      provider === "default"
        ? makeTestConfig()
        : makeTestConfig({
            models: {
              provider: "openai",
              model: "gpt-4o-mini",
              orchestratorProvider: "anthropic",
              orchestratorModel: "claude-sonnet-4-5",
              fallbackProvider: "google",
              fallbackModel: "gemini-2.5-pro",
            },
          });
    const apis = await callOrErrorAsync(() => reviewRecoveryModelApis(apiCfg));
    observe("recovery", {
      baseSha,
      boundHead: variant?.headSha ?? null,
      sameDigest: typeof originalDigest === "string" && originalDigest === changedDigest,
      sameBinding:
        original !== null &&
        variant !== null &&
        variant.inputFingerprint === original.inputFingerprint,
      fingerprint: canonicalDigest,
      apis,
    });
    observe("reach", change);
  },
  check: (_plan, trace, expected) =>
    differs("recovery", recoveryLaw, valueAt(trace, "recovery"), expected) ?? pass,
  calibrations: [
    {
      name: "a previous head keeps the same binding",
      law: recoveryLaw,
      history: { constructed: "head" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "recovery"
            ? {
                ...entry,
                value: { ...(entry.value as object), sameBinding: true },
              }
            : entry,
        ),
    },
  ],
});
