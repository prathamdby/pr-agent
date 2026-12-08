/**
 * The verification ledger owes a clean thread map and exact receipts after reload.
 * `verificationHeadFreshness` owes the bound and live heads when publication is stale.
 *
 * ```ts
 * await loadVerificationThreadLedger(pool, { resourceKey }) // → only thread entries, with their receipts
 * matchesVerificationThreadCompletion(receipt, expected) // → false when a different root was completed
 * verificationHeadFreshness("old", "new") // → stale, retaining both heads
 * ```
 *
 * Why is a malformed sibling different from a missing receipt? A malformed
 * sibling must not hide a valid thread, but a missing receipt must never
 * stand in for the operation it was meant to prove.
 *
 * For every recorded thread map, durable reload preserves valid entries and
 * discards non-thread keys, without making inherited keys appear to exist.
 * For every receipt lookup, exact operation evidence is required; fixed and
 * already resolved threads may lack a required stub. Authority:
 * test/verificationThreadLedger.test.ts and the approved TASK-3 ledger law.
 * For every pair of bound and provider heads, only equality is fresh.
 * Authority: docs/features.md, verification on the current head.
 *
 * The model uses only the planned good entries, an evidence table, and head
 * equality. The driver records the lookup result, storage reload, and gate
 * return. PGlite does not prove concurrency; the gate supplies no GitHub
 * transport, and the legacy positive integer list is the migration domain.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import {
  loadVerificationThreadLedger,
  matchesVerificationThreadCompletion,
  parseVerificationThreadLedger,
  saveVerificationThreadLedger,
  type VerificationThreadCompletion,
  type VerificationThreadLedger,
} from "../src/agentWork/verificationThreadLedger.ts";
import { verificationHeadFreshness } from "../src/agentWork/verificationPublishGate.ts";
import {
  insertOracleWork,
  oracleHead,
  oracleId,
  oracleOtherHead,
  oracleResource,
} from "./durabilityFixture.ts";
import { inOracleDatabase } from "./oracleDatabase.ts";

const ledgerLaw = "durable reload keeps only thread entries";
const ledgerModes = [
  "modern",
  "legacy",
  "malformed sibling",
  "malformed evidence",
  "prototype key",
  "non-thread key",
] as const;
const ledgerHistory = fc.record({
  mode: fc.constantFrom(...ledgerModes),
  root: fc.integer({ min: 1, max: 99_999 }),
});

function threadEntry(root: number) {
  const completion = {
    workItemId: oracleId(1),
    operationKey: `verification:thread:${root}`,
    headSha: oracleHead,
    verdict: "dismissed",
    stubOutcome: "written",
    stubCommentId: root + 2,
    resolutionOutcome: "resolved",
  } as const;
  return {
    lastVerdict: "dismissed",
    lastHeadSha: oracleHead,
    stubCommentId: root + 2,
    terminal: true,
    completion,
    objections: [
      {
        commentId: root + 3,
        updatedAt: "2026-01-01T14:32:47Z",
        decision: "hold",
        answerCommentId: root + 4,
      },
      { commentId: root + 5, updatedAt: "2026-01-01T14:32:47Z", decision: "not_objection" },
    ],
  } as const;
}

const failureSignal = { headSha: oracleHead, commentId: 17, surface: "ci_cell" } as const;
const ledgerView = (ledger: VerificationThreadLedger) => ({
  entries: Object.entries(ledger.threads),
  cleanPrototype: !("lastVerdict" in ledger.threads),
  signal: ledger.failureSignal,
});

oracleProperty({
  id: "verification-thread-ledger-reload",
  owns: [
    "src/agentWork/verificationThreadLedger.ts#loadVerificationThreadLedger",
    "src/agentWork/verificationThreadLedger.ts#saveVerificationThreadLedger",
    "src/agentWork/verificationThreadLedger.ts#parseVerificationThreadLedger",
  ],
  law: {
    statement:
      "For every ledger reload, preserve valid thread evidence, excluding malformed siblings and non-thread keys.",
    authority:
      "test/verificationThreadLedger.test.ts: exact receipts, malformed siblings, legacy actedThreadIds and failure signal; TASK-3 thread-map integrity.",
    limits:
      "Single-session publish records; bounded positive GitHub root IDs; no multi-client isolation. Real SQL runs two bases so the oracle gate stays fast; every required state is constructed.",
  },
  // Input variants change the sibling without changing the good root.
  histories: {
    arbitrary: ledgerHistory,
    runs: 8,
    bases: 2,
    fixedSeeds: [725443],
    states: ledgerModes,
    constructed: ledgerModes.map((mode) => ({
      name: mode,
      enters: [mode],
      build: (base: { mode: (typeof ledgerModes)[number]; root: number }) => ({ ...base, mode }),
    })),
  },
  model: ({ mode, root }) => {
    const { completion: _completion, ...sibling } = threadEntry(root + 1);
    return {
      entries: [
        [String(root), mode === "legacy" ? { lastVerdict: "skipped" } : threadEntry(root)],
        ...(mode === "malformed evidence" ? [[String(root + 1), sibling]] : []),
      ],
      cleanPrototype: true,
      signal: failureSignal,
    };
  },
  // Save the public ledger, then reload from the migration-backed repository.
  // The legacy payload goes through the parser before it can be saved again.
  driver: async ({ mode, root }, observe) => {
    const entry = threadEntry(root);
    const sibling =
      mode === "prototype key"
        ? "__proto__"
        : mode === "non-thread key"
          ? "constructor"
          : String(root + 1);
    const threads = {
      [String(root)]:
        mode === "malformed evidence"
          ? {
              ...entry,
              objections: [...entry.objections, 1, { ...entry.objections[0], commentId: 0 }],
            }
          : entry,
      ...(mode === "modern"
        ? {}
        : mode === "malformed evidence"
          ? {
              [sibling]: {
                ...threadEntry(root + 1),
                completion: { ...entry.completion, stubOutcome: "unknown" },
              },
            }
          : { [sibling]: mode === "malformed sibling" ? { stubCommentId: 3 } : entry }),
    };
    await inOracleDatabase(async (db) => {
      await insertOracleWork(db, { id: oracleId(1), type: "verification", status: "completed" });
      const input =
        mode === "legacy"
          ? { actedThreadIds: [root, "bad"], failureSignal }
          : { threads, failureSignal };
      let parsed: unknown;
      let reloaded: unknown;
      try {
        const before = parseVerificationThreadLedger(input);
        parsed = ledgerView(before);
        await saveVerificationThreadLedger(db, {
          resourceKey: oracleResource,
          workItemId: oracleId(1),
          leaseEpoch: null,
          ledger: before,
        });
        reloaded = ledgerView(
          await loadVerificationThreadLedger(db, { resourceKey: oracleResource }),
        );
      } catch (error) {
        const failure = { error: error instanceof Error ? error.message : String(error) };
        if (parsed === undefined) parsed = failure;
        reloaded = failure;
      }
      observe("parsed", parsed);
      observe("reloaded", reloaded);
      observe("reach", mode);
    });
  },
  check: (_plan, trace, expected) =>
    differs(
      "parsed",
      ledgerLaw,
      trace.find((entry) => entry.checkpoint === "parsed")?.value,
      expected,
    ) ??
    differs(
      "reloaded",
      ledgerLaw,
      trace.find((entry) => entry.checkpoint === "reloaded")?.value,
      expected,
    ) ??
    pass,
  calibrations: [
    {
      name: "a malformed sibling supplies inherited state",
      law: ledgerLaw,
      history: { constructed: "prototype key" },
      corrupt: (trace, { root }) =>
        trace.map((entry) =>
          entry.checkpoint === "parsed"
            ? {
                ...entry,
                value: {
                  entries: [[String(root), threadEntry(root)]],
                  cleanPrototype: false,
                  signal: failureSignal,
                },
              }
            : entry,
        ),
    },
  ],
});

const receiptLaw = "completion evidence matches the requested action";
const receiptModes = [
  "exact",
  "no receipt",
  "work item",
  "root",
  "head",
  "verdict",
  "resolve",
  "stub",
] as const;
const verdicts = ["skipped", "dismissed", "fixed", "already-resolved"] as const;
const stubOutcomes = ["written", "missing", "not_required"] as const;
const expectedStubTypes = ["boolean", "not a boolean"] as const;
const receiptHistory = fc.record({
  mismatch: fc.constantFrom(...receiptModes),
  verdict: fc.constantFrom(...verdicts),
  requiresStub: fc.boolean(),
  expectedStubType: fc.constantFrom(...expectedStubTypes),
  stubOutcome: fc.constantFrom(...stubOutcomes),
  root: fc.integer({ min: 1, max: 99_999 }),
});
const legalStubs = {
  skipped: ["written"],
  dismissed: ["written"],
  fixed: ["written", "missing"],
  "already-resolved": ["written", "missing"],
} as const;

oracleProperty({
  id: "verification-thread-completion-evidence",
  owns: ["src/agentWork/verificationThreadLedger.ts#matchesVerificationThreadCompletion"],
  law: {
    statement:
      "For every completion lookup, the matching work item, root, head, verdict, stub and resolution are required evidence.",
    authority:
      "test/verificationThreadLedger.test.ts: exact completion receipts; TASK-3 receipt matching law.",
    limits:
      "Durable receipt shape, after parsing; stub IDs are validated by the ledger parser. An expected requiresStub that is not a boolean matches nothing.",
  },
  histories: {
    arbitrary: receiptHistory,
    runs: 30,
    fixedSeeds: [725443],
    states: [
      ...receiptModes,
      "invalid expectation",
      "missing stub permitted",
      "missing stub forbidden",
      "no stub required",
      "skipped needs no resolution",
    ],
    constructed: [
      ...receiptModes.map((mismatch) => ({
        name: mismatch,
        enters: [mismatch],
        build: (base: { root: number }) => ({
          root: base.root,
          mismatch,
          verdict: "dismissed" as const,
          requiresStub: true,
          expectedStubType: "boolean" as const,
          stubOutcome: "written" as const,
        }),
      })),
      {
        name: "invalid expectation",
        enters: ["invalid expectation"],
        build: (base: { root: number }) => ({
          root: base.root,
          mismatch: "exact" as const,
          verdict: "dismissed" as const,
          requiresStub: true,
          expectedStubType: "not a boolean" as const,
          stubOutcome: "written" as const,
        }),
      },
      ...(
        [
          ["missing stub permitted", "fixed", true, "missing"],
          ["missing stub forbidden", "dismissed", true, "missing"],
          ["no stub required", "dismissed", false, "not_required"],
          ["skipped needs no resolution", "skipped", true, "written"],
        ] as const
      ).map(([name, verdict, requiresStub, stubOutcome]) => ({
        name,
        enters: [name],
        build: (base: { root: number }) => ({
          root: base.root,
          mismatch: "exact" as const,
          verdict,
          requiresStub,
          expectedStubType: "boolean" as const,
          stubOutcome,
        }),
      })),
    ],
  },
  // Only the evidence table grants a match. The planned mismatch is injected
  // independently in the driver at one field, so the other fields stay valid.
  model: ({ mismatch, verdict, requiresStub, expectedStubType, stubOutcome }) =>
    expectedStubType === "boolean" &&
    mismatch === "exact" &&
    (requiresStub
      ? (legalStubs[verdict] as readonly string[]).includes(stubOutcome)
      : stubOutcome === "not_required"),
  driver: ({ mismatch, verdict, requiresStub, expectedStubType, stubOutcome, root }, observe) => {
    const expected = {
      workItemId: oracleId(1),
      operationKey: `verification:thread:${root}`,
      headSha: oracleHead,
      verdict,
      requiresStub: expectedStubType === "boolean" ? requiresStub : "true",
    };
    const receipt: VerificationThreadCompletion = {
      workItemId: mismatch === "work item" ? oracleId(2) : expected.workItemId,
      operationKey: mismatch === "root" ? `verification:thread:${root + 1}` : expected.operationKey,
      headSha: mismatch === "head" ? oracleOtherHead : expected.headSha,
      verdict: mismatch === "verdict" ? (verdict === "fixed" ? "dismissed" : "fixed") : verdict,
      stubOutcome: mismatch === "stub" ? (requiresStub ? "not_required" : "written") : stubOutcome,
      stubCommentId: root + 2,
      resolutionOutcome:
        (verdict === "skipped") !== (mismatch === "resolve") ? "not_required" : "resolved",
    };
    observe(
      "match",
      matchesVerificationThreadCompletion(
        mismatch === "no receipt" ? undefined : receipt,
        expected,
      ),
    );
    observe("reach", mismatch);
    if (expectedStubType === "not a boolean") observe("reach", "invalid expectation");
    if (requiresStub && stubOutcome === "missing") {
      observe(
        "reach",
        verdict === "fixed" || verdict === "already-resolved"
          ? "missing stub permitted"
          : "missing stub forbidden",
      );
    }
    if (!requiresStub) observe("reach", "no stub required");
    if (verdict === "skipped") observe("reach", "skipped needs no resolution");
  },
  check: (_plan, trace, expected) =>
    differs("match", receiptLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "a receipt from a different root serves as evidence",
      law: receiptLaw,
      history: { constructed: "root" },
      corrupt: (trace) =>
        trace.map((entry) => (entry.checkpoint === "match" ? { ...entry, value: true } : entry)),
    },
  ],
});

const headLaw = "stale verification cannot be current";
oracleProperty({
  id: "verification-head-freshness",
  owns: ["src/agentWork/verificationPublishGate.ts#verificationHeadFreshness"],
  law: {
    statement:
      "For every bound and provider head, inequality gives stale with both head IDs, not fresh.",
    authority: "docs/features.md: verification on the current head.",
    limits: "Head comparison at the gate; no remote provider or race after the head read.",
  },
  histories: {
    arbitrary: fc.record({ changed: fc.boolean(), root: fc.integer({ min: 1, max: 99_999 }) }),
    fixedSeeds: [725443],
    runs: 16,
    states: ["unchanged", "changed"],
    constructed: [
      { name: "unchanged", enters: ["unchanged"], build: (base) => ({ ...base, changed: false }) },
      { name: "changed", enters: ["changed"], build: (base) => ({ ...base, changed: true }) },
    ],
  },
  model: ({ changed, root }) =>
    changed
      ? { kind: "stale", boundHeadSha: String(root), latestHeadSha: String(root + 1) }
      : { kind: "fresh" },
  driver: ({ changed, root }, observe) => {
    const bound = String(root);
    const latest = String(root + Number(changed));
    observe("gate", verificationHeadFreshness(bound, latest));
    observe("reach", bound === latest ? "unchanged" : "changed");
  },
  check: (_plan, trace, expected) => differs("gate", headLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "a changed head passes the freshness gate",
      law: headLaw,
      history: { constructed: "changed" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "gate" ? { ...entry, value: { kind: "fresh" } } : entry,
        ),
    },
  ],
});
