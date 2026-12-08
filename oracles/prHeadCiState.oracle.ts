/**
 * `applyPrHeadCiFact` and verification signal writes owe a monotonic
 * per-head revision. `headCiListingPhase` owes source-scoped eligibility.
 *
 * ```ts
 * await applyPrHeadCiFact(client, duplicate) // → unchanged revision
 * await advancePrHeadCiRevisionForVerificationSignal(client, effectiveSignal) // → one bump
 * headCiListingPhase(onlyExhaustedSources) // → "none"
 * ```
 *
 * A slow queued event must not restore "pending" after the same check
 * completed. Nor may a clear for another head remove current evidence.
 *
 * For every delivered fact, only a newer event for its source identity
 * advances that head's revision. Effective verification changes advance once.
 * For every listing decision, denied and retry-exhausted sources do not vote
 * to list, even if they have pending facts. Authority: docs/agent-work-ops.md
 * CI projection and the CI projection integration tests.
 *
 * The reference keeps the latest fact per head and a single verification
 * signal head. The driver reads each result and reloads both durable head
 * rows, so a write that reaches the wrong head is visible.
 * These histories do not cover cap eviction, snapshots, or concurrent merges.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import {
  advancePrHeadCiRevisionForVerificationSignal,
  applyPrHeadCiFact,
  headCiListingPhase,
  isEffectiveVerificationSignalTransition,
  loadPrHeadCiState,
  type VerificationSignalPrior,
} from "../src/agentWork/prHeadCiState.ts";
import type { CiCheckFact } from "../src/review/ci/ciFacts.ts";
import { oracleHead, oracleOtherHead } from "./durabilityFixture.ts";
import { inOracleDatabase } from "./oracleDatabase.ts";

const revisionLaw = "only accepted CI evidence advances revision";
const eventKinds = [
  "waiting",
  "completed",
  "waiting elsewhere",
  "completed elsewhere",
  "signal here",
  "signal elsewhere",
  "clear here",
  "clear elsewhere",
] as const;
type Event = (typeof eventKinds)[number];
const revisionHistory = fc.record({
  checkId: fc.integer({ min: 1, max: 1000 }),
  events: fc.array(fc.constantFrom(...eventKinds), { minLength: 1, maxLength: 9 }),
});
const reachHistories = [
  ["duplicate", ["waiting", "waiting"]],
  ["superseded", ["completed", "waiting"]],
  ["material update", ["waiting", "completed"]],
  ["second head fact", ["waiting elsewhere", "completed elsewhere"]],
  ["heads stay separate", ["waiting", "waiting elsewhere", "completed elsewhere", "completed"]],
  ["wrong-head clear", ["signal here", "clear elsewhere"]],
  ["effective clear", ["signal here", "clear here", "clear here"]],
  ["signal moves", ["signal here", "signal here", "signal elsewhere"]],
] as const satisfies ReadonlyArray<readonly [string, readonly Event[]]>;
const factKinds = new Set(["waiting", "completed", "waiting elsewhere", "completed elsewhere"]);
const factKind = (event: Event | undefined) =>
  event === undefined
    ? undefined
    : event === "waiting" || event === "waiting elsewhere"
      ? "waiting"
      : event === "completed" || event === "completed elsewhere"
        ? "completed"
        : undefined;
const headAt = (index: number) => (index === 1 ? oracleOtherHead : oracleHead);

function checkFact(checkId: number, source: "check_run" | "status", complete: boolean) {
  return {
    name: "lint",
    source,
    status: complete ? (source === "status" ? "failure" : "completed") : "pending",
    conclusion: complete ? "failure" : null,
    url: null,
    external_id: null,
    app_id: source === "check_run" ? 9 : null,
    check_run_id: source === "check_run" ? checkId : null,
    observed_at: complete ? "2026-09-13T00:00:02.000Z" : "2026-09-13T00:00:01.000Z",
  } satisfies CiCheckFact;
}

oracleProperty({
  id: "pr-head-ci-monotonic-revision",
  owns: [
    "src/agentWork/prHeadCiState.ts#applyPrHeadCiFact",
    "src/agentWork/prHeadCiState.ts#isEffectiveVerificationSignalTransition",
    "src/agentWork/prHeadCiState.ts#advancePrHeadCiRevisionForVerificationSignal",
    "src/agentWork/prHeadCiState.ts#loadPrHeadCiState",
  ],
  law: {
    statement:
      "For every head, accepted material CI facts and effective verification changes each advance revision once; duplicates and superseded evidence never advance it.",
    authority:
      "docs/agent-work-ops.md: CI facts and verification revision; test/integration/ciProjection.integration.test.ts.",
    limits:
      "Two heads, one check identity and one verification signal; no snapshots, eviction, or concurrency. Real SQL runs two bases so the oracle gate stays fast; every required state is constructed.",
  },
  histories: {
    arbitrary: revisionHistory,
    fixedSeeds: [725443],
    runs: 9,
    bases: 2,
    states: reachHistories.map(([name]) => name),
    constructed: reachHistories.map(([name, events]) => ({
      name,
      enters: [name],
      build: (base: { checkId: number; events: Event[] }) => ({ ...base, events: [...events] }),
    })),
  },
  // Each head counts its own accepted events. A completion outranks that head's
  // older waiting fact. The verification signal is a head identity, not a
  // boolean alone, and a fact for one head never changes the other head's row.
  model: ({ events }) => {
    const versions = [0, 0];
    const latest: (Event | undefined)[] = [undefined, undefined];
    const present = [false, false];
    let signal: number | undefined;
    const rollupOf = (index: number) =>
      latest[index] === undefined
        ? "none"
        : factKind(latest[index]) === "completed"
          ? "failing"
          : "pending";
    return events.map((event) => {
      const index = event.endsWith("elsewhere") ? 1 : 0;
      present[index] = true;
      const previousRollup = rollupOf(index);
      let result;
      const kind = factKind(event);
      if (kind !== undefined) {
        const prior = latest[index];
        const accepted =
          prior === undefined || (factKind(prior) === "waiting" && kind === "completed");
        if (accepted) {
          latest[index] = event;
          versions[index] += 1;
        }
        result = {
          accepted,
          version: versions[index],
          previousRollup,
          rollup: rollupOf(index),
        };
      } else {
        const set = event.startsWith("signal");
        const bumped = set ? signal !== index : signal === index;
        if (bumped) {
          versions[index] += 1;
          signal = set ? index : undefined;
        }
        result = { bumped, version: versions[index] };
      }
      return {
        result,
        rows: [0, 1]
          .filter((candidate) => present[candidate])
          .map((candidate) => ({
            headSha: headAt(candidate),
            version: versions[candidate],
            rollup: rollupOf(candidate),
            conclusions:
              latest[candidate] === undefined
                ? []
                : [factKind(latest[candidate]) === "completed" ? "failure" : null],
          })),
      };
    });
  },
  driver: async ({ events, checkId }, observe) => {
    await inOracleDatabase(async (db) => {
      const client = await db.connect();
      let prior: VerificationSignalPrior | null = null;
      const latestDelivered: (Event | undefined)[] = [undefined, undefined];
      try {
        for (const event of events) {
          const index = event.endsWith("elsewhere") ? 1 : 0;
          const headSha = index === 1 ? oracleOtherHead : oracleHead;
          const target = { owner: "oracle", repo: "repo", headSha };
          let result;
          if (factKinds.has(event)) {
            const kind = factKind(event);
            result = await applyPrHeadCiFact(client, {
              ...target,
              fact: checkFact(checkId, "check_run", kind === "completed"),
            });
            const delivered = factKind(latestDelivered[index]);
            if (delivered === kind) observe("reach", "duplicate");
            if (delivered === "completed" && kind === "waiting") observe("reach", "superseded");
            if (delivered === "waiting" && kind === "completed")
              observe("reach", "material update");
            if (delivered !== "completed") latestDelivered[index] = event;
          } else {
            const active = event.startsWith("signal");
            if (!active && prior?.active)
              observe("reach", prior.headSha === headSha ? "effective clear" : "wrong-head clear");
            if (active && prior?.active && prior.headSha !== headSha)
              observe("reach", "signal moves");
            const effective = isEffectiveVerificationSignalTransition(prior, { active, headSha });
            result = await advancePrHeadCiRevisionForVerificationSignal(client, {
              ...target,
              effective,
            });
            if (effective) prior = { active, headSha };
          }
          const rows: {
            headSha: string;
            version: number;
            rollup: string;
            conclusions: (string | null)[];
          }[] = [];
          for (const head of [oracleHead, oracleOtherHead]) {
            const row = await loadPrHeadCiState(db, target.owner, target.repo, head);
            if (row != null)
              rows.push({
                headSha: row.headSha,
                version: row.version,
                rollup: row.rollup,
                conclusions: Object.values(row.checks).map((fact) => fact.conclusion),
              });
          }
          observe("revision", { result, rows });
          if (factKinds.has(event) && index === 1) {
            observe("reach", "second head fact");
            if (rows.length === 2) observe("reach", "heads stay separate");
          }
        }
      } finally {
        client.release();
      }
    });
  },
  check: (_plan, trace, expected) =>
    differs(
      "revision",
      revisionLaw,
      trace.filter((entry) => entry.checkpoint === "revision").map((entry) => entry.value),
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: "duplicate waiting delivery advances revision",
      law: revisionLaw,
      history: { constructed: "duplicate" },
      corrupt: (trace) => {
        const last = trace.findLastIndex((entry) => entry.checkpoint === "revision");
        return trace.map((entry, i) =>
          i === last
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  result: {
                    accepted: true,
                    version: 2,
                    previousRollup: "pending",
                    rollup: "pending",
                  },
                },
              }
            : entry,
        );
      },
    },
  ],
});

const listingLaw = "only eligible sources can require a listing";
const accessKinds = ["denied", "unknown", "available"] as const;
const availability = fc.record({
  access: fc.constantFrom(...accessKinds),
  listingRequired: fc.boolean(),
  count: fc.integer({ min: 0, max: 5 }),
  pending: fc.boolean(),
});
const listingHistory = fc.record({
  seeded: fc.boolean(),
  legacy: fc.boolean(),
  checks: availability,
  statuses: availability,
});
const sourceState = ({
  access,
  listingRequired,
  count,
}: {
  access: (typeof accessKinds)[number];
  listingRequired: boolean;
  count: number;
}) => ({ access, listingRequired, unknownReadCount: count });
const idle = { access: "available", listingRequired: false, count: 0, pending: false } as const;
const listingCases = [
  [
    "denied with pending evidence",
    { ...idle, access: "denied", pending: true, listingRequired: true },
  ],
  ["unknown 2", { ...idle, access: "unknown", count: 2 }],
  ["unknown 3", { ...idle, access: "unknown", count: 3 }],
  ["unknown 4", { ...idle, access: "unknown", count: 4 }],
  ["available pending", { ...idle, pending: true }],
  ["available explicit listing", { ...idle, listingRequired: true }],
] as const;

oracleProperty({
  id: "pr-head-ci-listing-eligibility",
  owns: ["src/agentWork/prHeadCiState.ts#headCiListingPhase"],
  law: {
    statement:
      "For every listing decision, only eligible sources or pending legacy facts require a listing; a denied or retry-exhausted source cannot require one by itself.",
    authority:
      "docs/agent-work-ops.md: independent CI source access and bounded unknown reads; TASK-3 counts 2/3/4.",
    limits:
      "Legacy rows with a known rollup and source-aware rows; actual remote reads are not exercised. Each constructed case fixes both source states, so one base is enough.",
  },
  histories: {
    arbitrary: listingHistory,
    fixedSeeds: [725443],
    runs: 25,
    bases: 1,
    states: [
      ...listingCases.map(([name]) => name),
      "status can independently require listing",
      "unseeded eligible",
      "legacy pending",
    ],
    constructed: [
      ...listingCases.map(([name, checks]) => ({
        name,
        enters: [name],
        build: () => ({ seeded: true, legacy: false, checks, statuses: idle }),
      })),
      {
        name: "status can independently require listing",
        enters: ["status can independently require listing"],
        build: () => ({
          seeded: true,
          legacy: false,
          checks: listingCases[0][1],
          statuses: { ...idle, pending: true },
        }),
      },
      {
        name: "unseeded eligible",
        enters: ["unseeded eligible"],
        build: () => ({
          seeded: false,
          legacy: false,
          checks: listingCases[1][1],
          statuses: idle,
        }),
      },
      {
        name: "legacy pending",
        enters: ["legacy pending"],
        build: () => ({
          seeded: true,
          legacy: true,
          checks: { ...idle, pending: true },
          statuses: idle,
        }),
      },
    ],
  },
  // The source's vote is independent: unknown has three tries, available
  // requires evidence of unfinished work, and denied never votes.
  model: ({ seeded, legacy, checks, statuses }) => {
    if (legacy)
      return !seeded ? "seed" : checks.pending || statuses.pending ? "pending-refresh" : "none";
    const needs = [checks, statuses].some(
      ({ access, count, pending, listingRequired }) =>
        ({ denied: false, unknown: count < 3, available: pending || listingRequired })[access],
    );
    return needs ? (seeded ? "pending-refresh" : "seed") : "none";
  },
  driver: ({ seeded, legacy, checks, statuses }, observe) => {
    observe(
      "listing",
      headCiListingPhase({
        seededAt: seeded ? new Date(0) : null,
        rollup: "passing",
        checks: {
          run: checkFact(7, "check_run", !checks.pending),
          status: checkFact(7, "status", !statuses.pending),
        },
        sourceAvailability: legacy
          ? undefined
          : { checks: sourceState(checks), statuses: sourceState(statuses) },
      }),
    );
    if (legacy) {
      if (seeded && (checks.pending || statuses.pending)) observe("reach", "legacy pending");
      return;
    }
    if (checks.access === "denied" && checks.pending)
      observe("reach", "denied with pending evidence");
    if (checks.access === "unknown" && checks.count >= 2 && checks.count <= 4)
      observe("reach", `unknown ${checks.count}`);
    if (checks.access === "available" && checks.pending) observe("reach", "available pending");
    if (checks.access === "available" && checks.listingRequired)
      observe("reach", "available explicit listing");
    if (checks.access === "denied" && statuses.pending && statuses.access === "available")
      observe("reach", "status can independently require listing");
    if (!seeded && checks.access === "unknown" && checks.count < 3)
      observe("reach", "unseeded eligible");
  },
  check: (_plan, trace, expected) =>
    differs("listing", listingLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "a denied source alone triggers a refresh",
      law: listingLaw,
      history: { constructed: "denied with pending evidence" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "listing" ? { ...entry, value: "pending-refresh" } : entry,
        ),
    },
  ],
});
