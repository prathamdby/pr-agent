/**
 * A review's persisted summary owes the same check and review event on replay
 * that live close selected. Verification changes standing only for opposite
 * complete evidence, a pending verdict reuses accepted provider writes,
 * terminal repair never reopens a closed check, and a slash follow-up keeps
 * one child across replays.
 *
 * ```ts
 * closeOutcomeForCoverage(partial, failingCheck) // → published failure
 * ownVerdictFromSummaryDetail(savedPartialFailure) // → the same failure
 * verificationReviewEvent(passingCheck, "CHANGES_REQUESTED") // → "APPROVE"
 * await schedulePushFollowUp(eligibleReplay) // → the same child, no new jobs
 * await reviewVerdict(params).pending() // → known or recovered check ID, otherwise null
 * await reviewVerdict(params).repairIfOpen() // → only unresolved terminal surfaces close
 * ```
 *
 * Incomplete coverage cannot justify a fresh approval, but it must not hide
 * an established blocker. A replay does not get to choose a new outcome.
 *
 * For every summary emitted by the writer, live and replayed checks and
 * standing updates agree. Authority: reviewVerdict.test.ts, summary replay.
 * For every verification conclusion and existing bot standing, only complete
 * opposite evidence changes standing. Authority: docs/features.md, verification.
 * For every tested startup, an accepted check is kept by identity even after
 * loss of response or revoked Checks access. An enabled commit status is
 * independent of startup. Terminal repair uses terminal work as its authority
 * and leaves a completed verdict closed. Authority: docs/agent-work-ops.md,
 * GitHub publish recovery and terminal repair; test/reviewVerdict.test.ts.
 * For every eligible slash review on a changed head, a pending follow-up
 * enqueues one child; an ineligible review never creates one. Authority:
 * docs/agent-work-ops.md, push supersede replacement.
 * For every repeated close, the first selected verdict is kept. Authority:
 * docs/agent-work-ops.md, concurrent closes keep the first selected verdict.
 *
 * Outcome and standing tables are independent; the follow-up model gives
 * one child a durable identity. Observations include provider call counts,
 * the child's persisted row, the parent marker, the check row, and accepted
 * operation intents. Old unrecognized partial reasons retain legacy ambiguity;
 * this uses a single SQL session and scripted provider responses, not provider
 * consistency or concurrent competing startup. Standing observes the decision.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import type { PgBoss } from "pg-boss";
import {
  closeOutcomeForCoverage,
  githubReviewEventFromCloseOutcome,
  ownVerdictFromSummaryDetail,
  ownVerdictSurfaces,
  reviewVerdict,
  summaryCommentVerdictMeta,
} from "../src/agentWork/reviewVerdict.ts";
import { schedulePushFollowUp } from "../src/agentWork/reviewReschedule.ts";
import { verificationReviewEvent } from "../src/agentWork/verificationReviewVerdict.ts";
import { acquirePrActorLease } from "../src/agentWork/prActorLease.ts";
import { createFakePrSurface } from "../src/github/fakePrSurface.ts";
import {
  availableInstallationCapabilities,
  createReviewCapabilityPolicy,
} from "../src/github/installationCapabilities.ts";
import { makeReviewWorkItem } from "../test/helpers/agentWorkItems.ts";
import {
  insertOracleWork,
  oracleHead,
  oracleId,
  oracleOtherHead,
  oracleResource,
} from "./durabilityFixture.ts";
import { inOracleDatabase } from "./oracleDatabase.ts";

const replayLaw = "durable summary replays the live verdict";
const conclusions = ["success", "failure", "neutral"] as const;
const reasons = [undefined, "unjudged", "specialists", "unread"] as const;
const verdictHistory = fc.record({
  conclusion: fc.constantFrom(...conclusions),
  partial: fc.boolean(),
  blockers: fc.integer({ min: 1, max: 30 }),
  note: fc.string({ minLength: 1, maxLength: 15, unit: "grapheme-ascii" }),
  reason: fc.constantFrom(...reasons),
});
const verdictCases = [
  ["complete success", false, "success", undefined],
  ["complete neutral", false, "neutral", undefined],
  ["complete failure", false, "failure", undefined],
  ["unread success", true, "success", "unread"],
  ["partial neutral", true, "neutral", "specialists"],
  ["known partial failure", true, "failure", "specialists"],
  ["partial failure without reason", true, "failure", undefined],
] as const;

oracleProperty({
  id: "review-verdict-durable-replay",
  owns: [
    "src/agentWork/reviewVerdict.ts#closeOutcomeForCoverage",
    "src/agentWork/reviewVerdict.ts#summaryCommentVerdictMeta",
    "src/agentWork/reviewVerdict.ts#ownVerdictFromSummaryDetail",
    "src/agentWork/reviewVerdict.ts#githubReviewEventFromCloseOutcome",
    "src/agentWork/reviewVerdict.ts#ownVerdictSurfaces",
  ],
  law: {
    statement:
      "For every verdict and summary serialization carrying its coverage and check, live close and durable replay agree on check conclusion, blocker count, and review event.",
    authority:
      "test/reviewVerdict.test.ts: stored summary replay and partial coverage must not hide an established blocker; docs/agent-work-ops.md: terminal verdict repair.",
    limits:
      "Written summary details and nonempty notes; old ambiguous partial details and absent summaries are not new writer output.",
  },
  histories: {
    arbitrary: verdictHistory,
    fixedSeeds: [725443],
    runs: 22,
    states: verdictCases.map(([name]) => name),
    constructed: verdictCases.map(([name, partial, conclusion, reason]) => ({
      name,
      enters: [name],
      build: (base: {
        partial: boolean;
        conclusion: (typeof conclusions)[number];
        blockers: number;
        note: string;
        reason: (typeof reasons)[number];
      }) => ({ ...base, partial, conclusion, reason }),
    })),
  },
  // Coverage can prevent approval but cannot overrule a known failure.
  model: ({ conclusion, partial, note, blockers }) => {
    return conclusion === "failure"
      ? {
          check: "failure",
          event: "REQUEST_CHANGES",
          outcome: { kind: "published", conclusion, blockingCount: blockers },
        }
      : partial
        ? { check: "neutral", event: "COMMENT", outcome: { kind: "partial", note } }
        : {
            check: conclusion,
            event: conclusion === "success" ? "APPROVE" : "COMMENT",
            outcome: { kind: "published", conclusion, blockingCount: 0 },
          };
  },
  // Test the writer's full public coverage domain. The current caller
  // already selects the canonical kind; other callers need not preselect it.
  driver: ({ conclusion, partial, note, blockers, reason }, observe) => {
    const blockingCount = conclusion === "failure" ? blockers : 0;
    const live = closeOutcomeForCoverage(partial ? { kind: "partial", note } : undefined, {
      conclusion,
      blockingCount,
    });
    const metadata = summaryCommentVerdictMeta({
      kind: partial ? "partial" : "published",
      note,
      conclusion,
      blockingCount,
      partialReason: reason,
      checkFailSeverity: "P1",
    });
    const replay = ownVerdictFromSummaryDetail(
      JSON.parse(JSON.stringify(metadata)) as Record<string, unknown>,
    );
    for (const [checkpoint, outcome] of [
      ["live", live],
      ["replay", replay],
    ] as const) {
      observe(checkpoint, {
        outcome,
        event: githubReviewEventFromCloseOutcome(outcome),
        check: ownVerdictSurfaces(outcome).checkRun,
      });
    }
    for (const [name, isPartial, check, reasonCase] of verdictCases) {
      if (partial === isPartial && conclusion === check && reason === reasonCase)
        observe("reach", name);
    }
  },
  check: (_plan, trace, expected) =>
    differs("live", replayLaw, trace[0]?.value, expected) ??
    differs("replay", replayLaw, trace[1]?.value, expected) ??
    pass,
  calibrations: [
    {
      name: "unread success is replayed as approval",
      law: replayLaw,
      history: { constructed: "unread success" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "replay"
            ? {
                ...entry,
                value: {
                  check: "success",
                  event: "APPROVE",
                  outcome: { kind: "published", conclusion: "success", blockingCount: 0 },
                },
              }
            : entry,
        ),
    },
  ],
});

const standingLaw = "verification changes only opposite standing";
const standings = ["APPROVED", "CHANGES_REQUESTED", undefined] as const;
const standingCases = conclusions.flatMap((conclusion) =>
  standings.map((standing) => ({
    name: `${conclusion}/${standing ?? "no standing"}`,
    conclusion,
    standing,
  })),
);
oracleProperty({
  id: "verification-opposite-standing",
  owns: ["src/agentWork/verificationReviewVerdict.ts#verificationReviewEvent"],
  law: {
    statement:
      "For every verification finding check, only a complete conclusion opposite existing bot standing emits a new standing event.",
    authority:
      "docs/features.md: verification refreshes standing only when its evidence changes the verdict.",
    limits:
      "The pure standing decision; active-review, degradation exceptions and transport are separate checks. Each constructed history fixes its conclusion and standing, so one base is enough.",
  },
  histories: {
    arbitrary: fc.record({
      conclusion: fc.constantFrom(...conclusions),
      standing: fc.constantFrom(...standings),
    }),
    fixedSeeds: [725443],
    runs: 10,
    bases: 1,
    states: standingCases.map(({ name }) => name),
    constructed: standingCases.map(({ name, conclusion, standing }) => ({
      name,
      enters: [name],
      build: () => ({ conclusion, standing }),
    })),
  },
  // Neutral evidence has no candidate standing. An absent or already
  // matching standing is a no-op.
  model: ({ conclusion, standing }) =>
    new Map<string, string>([
      ["success/CHANGES_REQUESTED", "APPROVE"],
      ["failure/APPROVED", "REQUEST_CHANGES"],
    ]).get(`${conclusion}/${standing ?? "no standing"}`),
  driver: ({ conclusion, standing }, observe) => {
    observe(
      "standing",
      verificationReviewEvent(
        { conclusion, blockingCount: conclusion === "failure" ? 1 : 0 },
        standing,
      ),
    );
    observe("reach", `${conclusion}/${standing ?? "no standing"}`);
  },
  check: (_plan, trace, expected) =>
    differs("standing", standingLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "neutral evidence replaces a change request",
      law: standingLaw,
      history: { constructed: "neutral/CHANGES_REQUESTED" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "standing" ? { ...entry, value: "APPROVE" } : entry,
        ),
    },
  ],
});

const verdictIdentity = {
  owner: "oracle",
  repo: "repo",
  prNumber: 1,
  workItemId: oracleId(1),
  resourceKey: oracleResource,
  reviewLens: "review",
  headSha: oracleHead,
  summaryCommentId: null,
} as const;
const startupLaw = "pending recovers the exact accepted check and sends status separately";
const starts = ["accepted", "accepted but response lost", "rejected", "denied"] as const;
type Start = (typeof starts)[number];

oracleProperty({
  id: "review-verdict-startup",
  owns: ["src/agentWork/reviewVerdict.ts#reviewVerdict"],
  law: {
    statement:
      "For every tested startup, pending returns an accepted check ID, including after exact recovery or a later loss of access; without acceptance it returns null. An enabled pending status is sent once independently of the check result.",
    authority:
      "docs/agent-work-ops.md: exact GitHub publish recovery; test/reviewVerdict.test.ts: lost start response, retained ID, rejected start, and independent pending status.",
    limits:
      "Two serial calls with scripted provider acceptance; no competing reservation or real GitHub consistency. Real publish records run two bases so the oracle gate stays fast; every required state is constructed.",
  },
  histories: {
    arbitrary: fc.record({
      start: fc.constantFrom(...starts),
      commitStatusEnabled: fc.boolean(),
      id: fc.integer({ min: 1, max: 10000 }),
    }),
    fixedSeeds: [725443],
    runs: 5,
    bases: 2,
    states: [...starts, "stored ID after access revoked", "status without check"],
    constructed: starts.map((start) => ({
      name: start,
      enters: [
        start,
        ...(start === "accepted" ? ["stored ID after access revoked"] : []),
        ...(start === "denied" ? ["status without check"] : []),
      ],
      build: (base: { start: Start; commitStatusEnabled: boolean; id: number }) => ({
        ...base,
        start,
        commitStatusEnabled: true,
      }),
    })),
  },
  model: ({ start, commitStatusEnabled, id }) => {
    const accepted = start === "accepted" || start === "accepted but response lost";
    const facts = {
      checkId: accepted ? id : null,
      saved: accepted ? String(id) : null,
      startIntent: accepted ? "reconciled" : start === "rejected" ? "failed" : null,
      statusIntent: commitStatusEnabled ? "reconciled" : null,
    };
    return [
      {
        ...facts,
        calls: [
          ...(start === "denied" ? [] : [["start", oracleHead, oracleId(1)]]),
          ...(start === "accepted but response lost" ? [["find", oracleHead, oracleId(1)]] : []),
          ...(commitStatusEnabled ? [["status", oracleHead, "pending"]] : []),
        ],
      },
      { ...facts, calls: [] },
    ];
  },
  driver: async ({ start, commitStatusEnabled, id }, observe) => {
    await inOracleDatabase(async (db) => {
      await insertOracleWork(db, { id: verdictIdentity.workItemId });
      const { surface } = createFakePrSurface(verdictIdentity);
      const available = availableInstallationCapabilities({
        ...verdictIdentity,
        installationId: 1,
        appId: "oracle",
      });
      const denied = createReviewCapabilityPolicy({
        ...available,
        availability: { ...available.availability, checksRead: "denied", checksWrite: "denied" },
      });
      const check = { id, url: `https://github.com/oracle/repo/runs/${id}` };
      let providerCheck: typeof check | null = null;
      const calls: string[][] = [];
      for (const attempt of [1, 2]) {
        const prSurface = {
          ...surface,
          capabilities: attempt === 2 || start === "denied" ? denied : undefined,
          async startReviewCheck(head: string, externalId: string) {
            calls.push(["start", head, externalId]);
            if (start === "rejected") throw Object.assign(new Error("rejected"), { status: 401 });
            providerCheck = check;
            if (start === "accepted but response lost")
              throw Object.assign(new Error("response lost"), { status: 503 });
            return check;
          },
          async findReviewCheck(head: string, externalId: string) {
            calls.push(["find", head, externalId]);
            return head === oracleHead && externalId === verdictIdentity.workItemId
              ? providerCheck
              : null;
          },
          async setReviewCommitStatus(head: string, status: { state: string }) {
            calls.push(["status", head, status.state]);
          },
        };
        let checkId: unknown;
        try {
          checkId = await reviewVerdict({
            ...verdictIdentity,
            pool: db,
            prSurface,
            commitStatusEnabled,
          }).pending();
        } catch (error) {
          checkId = { error: String(error) };
        }
        const saved =
          (await db.query("SELECT github_id FROM publish_records WHERE step='check_run'")).rows[0]
            ?.github_id ?? null;
        const intents = (await db.query("SELECT mutation_kind,status FROM operation_intents")).rows;
        const startIntent =
          intents.find((row) => row.mutation_kind === "github.review_check_run")?.status ?? null;
        const statusIntent =
          intents.find((row) => row.mutation_kind === "github.review_commit_status")?.status ??
          null;
        if (attempt === 2 && saved != null) observe("reach", "stored ID after access revoked");
        if (attempt === 1 && saved == null && statusIntent != null)
          observe("reach", "status without check");
        observe("pending", { checkId, saved, startIntent, statusIntent, calls: calls.splice(0) });
      }
      observe("reach", start);
    });
  },
  check: (_plan, trace, expected) =>
    differs(
      "pending",
      startupLaw,
      trace.filter(({ checkpoint }) => checkpoint === "pending").map(({ value }) => value),
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: "the status is acknowledged without a transport call",
      law: startupLaw,
      history: { constructed: "denied" },
      corrupt: (trace) => {
        const first = trace.find(({ checkpoint }) => checkpoint === "pending");
        return trace.map((entry) =>
          entry === first ? { ...entry, value: { ...(entry.value as object), calls: [] } } : entry,
        );
      },
    },
  ],
});

const repairLaw = "terminal repair resolves open surfaces without reopening a verdict";
const repairCases = [
  { name: "active with no record", terminal: false, check: "missing", rejectStatus: false },
  { name: "terminal with no record", terminal: true, check: "missing", rejectStatus: false },
  { name: "terminal with open check", terminal: true, check: "open", rejectStatus: false },
  { name: "terminal with legacy close", terminal: true, check: "closed", rejectStatus: false },
  { name: "terminal retries rejected status", terminal: true, check: "open", rejectStatus: true },
] as const;
const repairHistory = fc.record({
  terminal: fc.boolean(),
  check: fc.constantFrom("missing", "open", "closed"),
  rejectStatus: fc.boolean(),
  id: fc.integer({ min: 1, max: 10000 }),
});

oracleProperty({
  id: "review-verdict-terminal-repair",
  owns: ["src/agentWork/reviewVerdict.ts#reviewVerdict"],
  law: {
    statement:
      "For every tested repair, a failed review closes its open check and enabled status once, leaving a rejected status unresolved until a later attempt succeeds; a running review and a legacy closed verdict are unchanged.",
    authority:
      "docs/agent-work-ops.md: terminal verdict repair and diagnostics; test/reviewVerdict.test.ts: stored and terminal check lifecycle.",
    limits:
      "Failed terminal work and a running neighbor, with serialized repair and an optional status rejection that proves the write was not accepted. Real publish records run two bases so the oracle gate stays fast; every required state is constructed.",
  },
  histories: {
    arbitrary: repairHistory,
    fixedSeeds: [725443],
    runs: 5,
    bases: 2,
    states: repairCases.map(({ name }) => name),
    constructed: repairCases.map(({ name, terminal, check, rejectStatus }) => ({
      name,
      enters: [name],
      build: (base: { id: number }) => ({ ...base, terminal, check, rejectStatus }),
    })),
  },
  model: ({ terminal, check, id, rejectStatus }) => {
    const repaired = terminal && check !== "closed";
    const finish = repaired && check === "open";
    const result = {
      githubId: check === "missing" ? null : String(id),
      checkState: repaired ? (finish ? "applied" : "skipped-for-this-run") : null,
      statusState: repaired ? "applied" : null,
      conclusion: repaired ? "action_required" : check === "closed" ? "success" : null,
    };
    const retryStatus = repaired && rejectStatus;
    return [
      {
        ...result,
        statusState: retryStatus ? "unresolved" : result.statusState,
        error: null,
        calls: [
          ...(finish ? [["finish", id, "action_required"]] : []),
          ...(repaired ? [["status", oracleHead, "error"]] : []),
        ],
      },
      { ...result, error: null, calls: retryStatus ? [["status", oracleHead, "error"]] : [] },
    ];
  },
  driver: async ({ terminal, check, id, rejectStatus }, observe) => {
    await inOracleDatabase(async (db) => {
      await insertOracleWork(db, {
        id: verdictIdentity.workItemId,
        status: terminal ? "failed" : "running",
      });
      if (check !== "missing") {
        await db.query(
          `INSERT INTO publish_records (id, work_item_id, resource_key, review_lens, step, github_id, status, detail)
           VALUES ($1,$2,$3,'review','check_run',$4,'completed',$5::jsonb)`,
          [
            oracleId(2),
            verdictIdentity.workItemId,
            oracleResource,
            String(id),
            JSON.stringify(
              check === "open"
                ? { status: "in_progress" }
                : { status: "completed", conclusion: "success" },
            ),
          ],
        );
      }
      const calls: (string | number)[][] = [];
      const { surface } = createFakePrSurface(verdictIdentity);
      const params = {
        ...verdictIdentity,
        pool: db,
        commitStatusEnabled: true,
      };
      let sawUnresolved = false;
      for (let round = 0; round < 2; round += 1) {
        let error: string | null = null;
        try {
          await reviewVerdict({
            ...params,
            prSurface: {
              ...surface,
              async finishReviewCheck({ checkRunId, conclusion }) {
                calls.push(["finish", checkRunId, conclusion]);
              },
              async setReviewCommitStatus(head, { state }) {
                calls.push(["status", head, state]);
                if (rejectStatus && round === 0) {
                  throw Object.assign(new Error("status rejected"), { status: 401 });
                }
              },
            },
          }).repairIfOpen();
        } catch (err) {
          error = String(err);
        }
        const row = (
          await db.query(
            `SELECT github_id AS "githubId", detail->>'ownCheckState' AS "checkState",
                  detail->>'ownStatusState' AS "statusState",
                  COALESCE(detail->'selectedOwnVerdict'->>'conclusion', detail->>'conclusion') AS conclusion
             FROM publish_records WHERE step='check_run'`,
          )
        ).rows[0];
        sawUnresolved ||= row?.statusState === "unresolved";
        observe("repair", {
          githubId: row?.githubId ?? null,
          checkState: row?.checkState ?? null,
          statusState: row?.statusState ?? null,
          conclusion: row?.conclusion ?? null,
          error,
          calls: calls.splice(0),
        });
      }
      const state = repairCases.find(
        (candidate) =>
          candidate.terminal === terminal &&
          candidate.check === check &&
          candidate.rejectStatus === rejectStatus,
      );
      if (state && (!rejectStatus || sawUnresolved)) observe("reach", state.name);
    });
  },
  check: (_plan, trace, expected) =>
    differs(
      "repair",
      repairLaw,
      trace.filter(({ checkpoint }) => checkpoint === "repair").map(({ value }) => value),
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: "a missing check row aborts terminal repair",
      law: repairLaw,
      history: { constructed: "terminal with no record" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "repair"
            ? { ...entry, value: { ...(entry.value as object), error: "No row" } }
            : entry,
        ),
    },
  ],
});

const doubleCloseLaw = "an accepted close keeps the first selected verdict";
const doubleCloseOrders = ["success then cancelled", "cancelled then success"] as const;
const doubleCloseHistory = fc.record({
  order: fc.constantFrom(...doubleCloseOrders),
});

oracleProperty({
  id: "review-verdict-close-once",
  owns: ["src/agentWork/publishRecordRepository.ts#claimOwnVerdict"],
  law: {
    statement:
      "For every repeated close of one review, the first selected verdict stays stored and no second check conclusion is sent.",
    authority:
      "docs/agent-work-ops.md: concurrent closes keep the first selected verdict; test/reviewVerdict.test.ts: terminal check lifecycle.",
    limits:
      "One terminal work item whose check was never started, and serialized closes; no concurrent lease holders. Real publish records run two bases so the oracle gate stays fast; every required state is constructed.",
  },
  histories: {
    arbitrary: doubleCloseHistory,
    fixedSeeds: [725443],
    runs: 5,
    bases: 2,
    states: [...doubleCloseOrders],
    constructed: doubleCloseOrders.map((order) => ({
      name: order,
      enters: [order],
      build: () => ({ order }),
    })),
  },
  model: ({ order }) => {
    const first = order.startsWith("success") ? "success" : "cancelled";
    return { afterFirst: first, afterSecond: first, sent: [] };
  },
  driver: async ({ order }, observe) => {
    await inOracleDatabase(async (db) => {
      const identity = {
        workItemId: verdictIdentity.workItemId,
        resourceKey: oracleResource,
        reviewLens: "review" as const,
      };
      await insertOracleWork(db, { id: identity.workItemId, status: "failed" });
      const sent: { checkRunId: number; conclusion: string }[] = [];
      const { surface } = createFakePrSurface(verdictIdentity);
      const verdict = reviewVerdict({
        ...verdictIdentity,
        pool: db,
        commitStatusEnabled: false,
        prSurface: {
          ...surface,
          async finishReviewCheck({ checkRunId, conclusion }) {
            sent.push({ checkRunId, conclusion });
          },
        },
      });
      const success = { kind: "published", conclusion: "success", blockingCount: 0 } as const;
      const first = order.startsWith("success") ? success : ({ kind: "cancelled" } as const);
      const second = order.startsWith("success") ? ({ kind: "cancelled" } as const) : success;
      const stored = async () => {
        const row = (
          await db.query(
            `SELECT detail->'selectedOwnVerdict'->>'conclusion' AS conclusion
               FROM publish_records WHERE work_item_id = $1 AND step = 'check_run'`,
            [identity.workItemId],
          )
        ).rows[0];
        return row?.conclusion ?? null;
      };
      await verdict.close(first);
      const afterFirst = await stored();
      await verdict.close(second);
      const afterSecond = await stored();
      observe("close", { afterFirst, afterSecond, sent });
      observe("reach", order);
    });
  },
  check: (_plan, trace, expected) =>
    differs(
      "close",
      doubleCloseLaw,
      trace.find((entry) => entry.checkpoint === "close")?.value,
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: "a second close replaces the selected verdict",
      law: doubleCloseLaw,
      history: { constructed: "success then cancelled" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "close"
            ? { ...entry, value: { ...(entry.value as object), afterSecond: "cancelled" } }
            : entry,
        ),
    },
  ],
});

const followUpLaw = "follow-up child and enqueue are idempotent";
const followUpCases = [
  "once",
  "auto",
  "replacement",
  "closed",
  "no lease",
  "same head",
  "cancel requested",
  "unmarked",
  "unallocated",
  "pending",
  "already enqueued",
] as const;
const followUpHistory = fc.record({
  scenario: fc.constantFrom(...followUpCases),
  replays: fc.integer({ min: 2, max: 4 }),
});

oracleProperty({
  id: "review-follow-up-idempotency",
  owns: ["src/agentWork/reviewReschedule.ts#schedulePushFollowUp"],
  law: {
    statement:
      "For every slash follow-up replay, ineligible state creates no child; eligible state retains one child and queues its jobs once.",
    authority:
      "docs/agent-work-ops.md: the worker schedules one automatic follow-up after the slash review; test/reviewReschedule.test.ts: follow-up early gates and replacement ID reuse.",
    limits:
      "Serialized calls with a controlled queue transport and stable live head; no enqueue failure or concurrent lifecycle mutation. Real SQL runs two bases so the oracle gate stays fast; every required state is constructed.",
  },
  histories: {
    arbitrary: followUpHistory,
    fixedSeeds: [725443],
    runs: 8,
    bases: 2,
    states: followUpCases,
    constructed: followUpCases.map((scenario) => ({
      name: scenario,
      enters: [scenario],
      build: (base: { scenario: (typeof followUpCases)[number]; replays: number }) => ({
        ...base,
        scenario,
      }),
    })),
  },
  // The marker identifies one child. Live-head reads are owed only after
  // cadence, source, prior replacement, cancellation and lease preconditions.
  model: ({ scenario, replays }) => {
    const retained = ["unallocated", "pending", "already enqueued"].includes(scenario);
    const expectedId = scenario === "unallocated" ? "allocated child" : oracleId(2);
    const headRead = [
      "same head",
      "cancel requested",
      "unmarked",
      "unallocated",
      "pending",
      "already enqueued",
    ].includes(scenario);
    return Array.from({ length: replays }, (_, i) => ({
      replacement: retained ? expectedId : null,
      child: retained
        ? {
            source: "auto",
            status: "queued",
            head_sha: "deferred-to-worker",
            webhook_event_id: oracleId(3),
          }
        : null,
      marker: retained ? "enqueued" : null,
      markerId: retained ? expectedId : null,
      heads: headRead ? i + 1 : 0,
      jobs:
        (scenario === "pending" || scenario === "unallocated") && i === 0
          ? ["agent-work-review", "agent-work-ack"].map((queue) => ({
              queue,
              id: expectedId,
              sameTransaction: true,
            }))
          : [],
    }));
  },
  driver: async ({ scenario, replays }, observe) => {
    await inOracleDatabase(async (db) => {
      const childId = oracleId(2);
      const event = oracleId(3);
      const initialMarker =
        scenario === "pending" || scenario === "already enqueued"
          ? {
              webhookEventId: event,
              replacementWorkItemId: childId,
              state: scenario === "pending" ? ("pending-enqueue" as const) : ("enqueued" as const),
            }
          : scenario === "unallocated"
            ? { webhookEventId: event }
            : undefined;
      const item = makeReviewWorkItem({
        id: oracleId(1),
        owner: "oracle",
        repo: "repo",
        installationId: 1,
        headSha: oracleHead,
        resourceKey: oracleResource,
        source: scenario === "auto" ? "auto" : "slash",
        payload: {
          pushFollowUp: initialMarker,
          staleHeadReplacement:
            scenario === "replacement"
              ? { replacementWorkItemId: childId, state: "pending-enqueue" }
              : undefined,
        },
      });
      await insertOracleWork(db, {
        id: item.id,
        payload: item.payload,
        source: item.source,
        cancel: scenario === "cancel requested",
      });
      await db.query(
        `INSERT INTO webhook_events (id, dedupe_key, event_name, body_sha256, processing_decision) VALUES ($1,'oracle','pull_request','oracle','accepted')`,
        [event],
      );
      if (scenario === "already enqueued") {
        await insertOracleWork(db, { id: childId, status: "queued", source: "auto" });
        await db.query(
          "UPDATE agent_work_items SET head_sha='deferred-to-worker', webhook_event_id=$2 WHERE id=$1",
          [childId, event],
        );
      }
      const lease = await acquirePrActorLease(db, {
        resourceKey: oracleResource,
        workType: "review",
        workItemId: item.id,
        holderId: "oracle",
        ttlSeconds: 60,
      });
      const jobs: { queue: string; id: string | undefined; sameTransaction: boolean }[] = [];
      const boss = {
        async findJobs(queue: string) {
          return jobs.some((job) => job.queue === queue) ? [{}] : [];
        },
        async send(
          queue: string,
          _data: unknown,
          options: NonNullable<Parameters<PgBoss["send"]>[2]>,
        ) {
          const visible = await options.db?.executeSql(
            "SELECT id FROM agent_work_items WHERE id=$1",
            [options.id],
          );
          jobs.push({
            queue,
            id: options.id,
            sameTransaction: visible?.rows[0]?.id === options.id,
          });
          return options.id!;
        },
      } as unknown as PgBoss;
      let heads = 0;
      let allocatedId: string | undefined;
      const identity = (id: unknown) =>
        allocatedId !== undefined && id === allocatedId ? "allocated child" : id;
      for (let i = 0; i < replays; i++) {
        const prior = jobs.length;
        const result = await schedulePushFollowUp({
          pool: db,
          boss,
          item,
          payload: item.payload,
          reviewCadence: scenario === "once" ? "once" : "every_push",
          pullRequestClosed: scenario === "closed",
          leaseEpoch: scenario === "no lease" ? null : lease.leaseEpoch,
          boundHeadSha: oracleHead,
          prSurface: {
            async getHeadSha() {
              heads++;
              return scenario === "same head" ? oracleHead : oracleOtherHead;
            },
          },
        });
        if (result) await result.afterComplete(boss);
        const children = (
          await db.query(
            "SELECT id,source,status,head_sha,webhook_event_id FROM agent_work_items WHERE id <> $1",
            [item.id],
          )
        ).rows;
        const marker = (
          await db.query(
            `SELECT payload->'pushFollowUp'->>'state' AS state,
                    payload->'pushFollowUp'->>'replacementWorkItemId' AS id
               FROM agent_work_items WHERE id = $1`,
            [item.id],
          )
        ).rows[0];
        if (i === 0 && scenario === "unallocated") allocatedId = children[0]?.id;
        const child = children.map(({ id, ...row }) =>
          identity(id) === identity(marker.id) ? row : { id, ...row },
        );
        observe("follow-up", {
          replacement: result === null ? null : identity(result?.replacementWorkItemId),
          child: child.length === 1 ? child[0] : child.length === 0 ? null : child,
          marker: marker.state,
          markerId: identity(marker.id),
          heads,
          jobs: jobs.slice(prior).map((job) => ({ ...job, id: identity(job.id) })),
        });
      }
      observe("reach", scenario);
    });
  },
  check: (_plan, trace, expected) =>
    differs(
      "follow-up",
      followUpLaw,
      trace.filter((entry) => entry.checkpoint === "follow-up").map((entry) => entry.value),
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: "an already enqueued child sends another review job",
      law: followUpLaw,
      history: { constructed: "already enqueued" },
      corrupt: (trace) =>
        trace.map((entry, i) =>
          i === 0
            ? { ...entry, value: { ...(entry.value as object), jobs: ["agent-work-review"] } }
            : entry,
        ),
    },
  ],
});
