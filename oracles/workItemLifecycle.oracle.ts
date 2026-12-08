/**
 * This oracle owns the SQL transition and sweep decisions for work items and
 * the attempt budget, failure classification, and escalation in `retryPolicy`.
 *
 * ```ts
 * await transition(db, staleLeaseStamp) // → no rows changed
 * await markLostRunningWorkFailed(pool, id, 60) // → false with a matching retry job
 * maxAttempts({ queue: { retryLimit: 0 } }) // → 1
 * escalatedToolRounds(2001, retryPlan) // → 4000
 * escalatedToolRounds(4001, retryPlan) // → 4001
 * ```
 *
 * Stamping an execution epoch is itself a fenced write. A live job can also
 * belong to an item by payload even though neither ID nor singleton key matches.
 * For every transition, all selectors, source states, cancellation conditions,
 * and lease conditions must match before SQL may change the row. For every
 * aged sweep candidate, matching live jobs or applicable leases protect it.
 * Authority: docs/agent-work-ops.md, retry and liveness; `staleQueuedWork.integration.test.ts`.
 * For every retry budget and supported base, the initial attempt is included,
 * failure disposition follows its reason, and the escalation cap limits
 * extra effort without taking away any of the base effort.
 *
 * A selection predicate, liveness fact set, and attempt table predict these
 * promises from plans. SQL rows and public return values are both observed.
 * This uses one SQL session, not multi-client locks. Retry inputs exercise
 * positive integral round budgets, including a base beyond the escalation cap.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import {
  escalatedToolRounds,
  escalatedVerificationInventory,
  escalationForAttempt,
  maxAttempts,
  retryDispositionFor,
} from "../src/agentWork/retryPolicy.ts";
import { transition } from "../src/agentWork/workItemTransitions.ts";
import {
  markLostRunningWorkFailed,
  markStaleQueuedWorkFailed,
} from "../src/agentWork/workItemStateRepository.ts";
import {
  cancelActiveReviews,
  cancelActiveTriage,
} from "../src/agentWork/intake/workItemRepository.ts";
import { fenceForEpoch, unleasedFence } from "../src/agentWork/writeFence.ts";
import { AppError } from "../src/errors/appError.ts";
import { makeTestConfig } from "../test/helpers/config.ts";
import { insertOracleWork, oracleHead, oracleId, oracleResource } from "./durabilityFixture.ts";
import { inOracleDatabase } from "./oracleDatabase.ts";

const transitionLaw = "only a selected authoritative transition writes";
const transitionModes = [
  "match",
  "status mismatch",
  "wrong lens",
  "wrong type",
  "wrong source",
  "wrong resource",
  "request cancel",
  "cancelled",
  "lease missing",
  "lease stale",
  "lease expired",
  "stamp",
  "stamp without lease",
  "unleased claim",
] as const;
const transitionHistory = fc.record({
  mode: fc.constantFrom(...transitionModes),
  patch: fc.integer(),
});

oracleProperty({
  id: "work-item-transition-fence",
  owns: ["src/agentWork/workItemTransitions.ts#transition"],
  law: {
    statement:
      "For every transition, a selector, status, cancellation, or lease condition that the row does not satisfy leaves the work row unchanged, including on an epoch stamp.",
    authority:
      "docs/topology.md: lease epochs guard writes; docs/agent-work-ops.md: worker claims, cancellation, and stale work.",
    limits:
      "A single chosen row and one unrelated control; no competing writers. Real SQL runs two bases so the oracle gate stays fast; every required state is constructed.",
  },
  histories: {
    arbitrary: transitionHistory,
    fixedSeeds: [725443],
    runs: 10,
    bases: 2,
    states: transitionModes,
    constructed: transitionModes.map((mode) => ({
      name: mode,
      enters: [mode],
      build: (base: { mode: (typeof transitionModes)[number]; patch: number }) => ({
        ...base,
        mode,
      }),
    })),
  },
  // Rejection preserves the original row. Stamping and completing change distinct fields.
  model: ({ mode, patch }) => {
    const admitted =
      mode === "match" ||
      mode === "stamp" ||
      mode === "request cancel" ||
      mode === "unleased claim";
    const stamp = mode === "stamp";
    const claim = stamp || mode === "stamp without lease" || mode === "unleased claim";
    const siblingQueued = mode === "unleased claim";
    return {
      result: {
        rowCount: Number(admitted),
        rows: admitted ? [{ id: oracleId(1), prior_status: claim ? "queued" : "running" }] : [],
      },
      rows: [
        {
          status: admitted ? (claim ? "running" : "completed") : claim ? "queued" : "running",
          execution_epoch: stamp ? 7 : 0,
          completed: admitted && !claim,
          started: claim ? admitted : true,
          cancel_requested: mode === "cancelled" || mode === "request cancel",
          payload: admitted ? { patch } : {},
        },
        {
          status: siblingQueued ? "queued" : "running",
          execution_epoch: 0,
          completed: false,
          started: !siblingQueued,
          cancel_requested: false,
          payload: {},
        },
      ],
    };
  },
  driver: async ({ mode, patch }, observe) => {
    await inOracleDatabase(async (db) => {
      const id = oracleId(1);
      const unleasedClaim = mode === "unleased claim";
      const stamp = mode === "stamp" || mode === "stamp without lease";
      const claim = stamp || unleasedClaim;
      await insertOracleWork(db, {
        id,
        status: claim ? "queued" : "running",
        cancel: mode === "cancelled",
      });
      await insertOracleWork(
        db,
        unleasedClaim
          ? { id: oracleId(2), status: "queued", reviewLens: "review-security" }
          : { id: oracleId(2), resource: "oracle/repo#2" },
      );
      const hasLease = mode !== "lease missing" && mode !== "stamp without lease" && !unleasedClaim;
      if (hasLease) {
        await db.query(
          `INSERT INTO pr_actor_leases (resource_key, work_type, work_item_id, holder_id, expires_at, lease_epoch)
          VALUES ($1,'review',$2,'oracle',now() + ($3::int * interval '1 second'),7)`,
          [oracleResource, id, mode === "lease expired" ? 0 : 60],
        );
      }
      const client = await db.connect();
      await client.query("BEGIN");
      const result = await transition(client, {
        selector: {
          id,
          resourceKey: mode === "wrong resource" ? "oracle/repo#2" : oracleResource,
          type: mode === "wrong type" ? "triage" : "review",
          ...(unleasedClaim
            ? {}
            : { reviewLens: mode === "wrong lens" ? "review-security" : "review" }),
          source: mode === "wrong source" ? "auto" : "slash",
        },
        lockPrior: { id },
        from:
          unleasedClaim || mode === "status mismatch" || stamp ? ["queued"] : ["queued", "running"],
        to: claim ? "running" : "completed",
        fence: unleasedClaim ? unleasedFence() : fenceForEpoch(mode === "lease stale" ? 6 : 7),
        stampExecutionEpoch: claim,
        requestCancel: mode === "request cancel",
        unlessCancelRequested: true,
        payloadPatch: JSON.stringify({ patch }),
        returning: ["id", "prior_status"],
      }).then(
        async (value) => {
          await client.query("COMMIT");
          return value;
        },
        async (error: unknown) => {
          await client.query("ROLLBACK");
          return { error: error instanceof Error ? error.message : String(error) };
        },
      );
      client.release();
      const { rows } = await db.query(
        `SELECT status, execution_epoch::int, completed_at IS NOT NULL AS completed,
           started_at IS NOT NULL AS started,
           cancel_requested_at IS NOT NULL AS cancel_requested, payload
           FROM agent_work_items ORDER BY id`,
      );
      observe("transition", { result, rows });
      observe("reach", mode);
    });
  },
  check: (_plan, trace, expected) =>
    differs("transition", transitionLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "a stale epoch still reports a transition",
      law: transitionLaw,
      history: { constructed: "lease stale" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "transition"
            ? { ...entry, value: { result: { rowCount: 1 }, rows: [] } }
            : entry,
        ),
    },
  ],
});

const bulkCancelLaw = "bulk cancel touches only the requested resource, type, and state";
const cancelAttribution = { kind: "user", login: "oracle" } as const;
const otherResource = "oracle/repo#2";
const triageSiblingPayload = {
  source: "slash",
  commentId: 5,
  scope: "all",
  replyTarget: { kind: "prConversation", prNumber: 1 },
} as const;
const inlineSiblingPayload = {
  ...triageSiblingPayload,
  replyTarget: { kind: "inlineReviewThread", prNumber: 1, inReplyToCommentId: 7 },
} as const;
const ackTargetSiblingPayload = {
  ...triageSiblingPayload,
  ackTargets: [{ kind: "pr", prNumber: 2 }],
} as const;
const siblingModes = ["none", "plain", "inline", "ack targets"] as const;
type SiblingMode = (typeof siblingModes)[number];
type BulkCancelHistory = {
  queued: number;
  running: number;
  sibling: SiblingMode;
  other: boolean;
};
const bulkCancelHistory = fc.record({
  queued: fc.integer({ min: 0, max: 2 }),
  running: fc.integer({ min: 0, max: 2 }),
  sibling: fc.constantFrom(...siblingModes),
  other: fc.boolean(),
});
const queuedReviewId = (index: number) => oracleId(1 + index);
const runningReviewId = (index: number) => oracleId(10 + index);
// The four review lenses are the only values the table admits; distinct lenses
// keep several active reviews legal on one resource key.
const REVIEW_LENSES = ["review", "review-security", "review-quality", "review-tests"];
const triageSiblingId = oracleId(20);
const otherResourceId = oracleId(21);
const extraTriageId = oracleId(22);
type WorkRowView = {
  id: string;
  type: string;
  status: string;
  cancelRequested: boolean;
};
type LeaseView = {
  resourceKey: string;
  workType: string;
  workItemId: string | null;
  holderId: string | null;
  expired: boolean;
};
const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
const cancelledReview = (id: string) => ({ id, source: "slash", headSha: oracleHead });

// Only rows on the requested resource and type are selected. Running rows also
// take a cancellation request, and the lease held by a selected row is released.
function bulkCancelModel({ queued, running, sibling, other }: BulkCancelHistory) {
  const reviewRows: WorkRowView[] = [
    ...Array.from({ length: queued }, (_, index) => ({
      id: queuedReviewId(index),
      type: "review",
      status: "cancelled",
      cancelRequested: false,
    })),
    ...Array.from({ length: running }, (_, index) => ({
      id: runningReviewId(index),
      type: "review",
      status: "cancelled",
      cancelRequested: true,
    })),
  ];
  const siblingRow: WorkRowView | undefined =
    sibling === "none"
      ? undefined
      : { id: triageSiblingId, type: "triage", status: "running", cancelRequested: false };
  const otherRow: WorkRowView | undefined = other
    ? { id: otherResourceId, type: "review", status: "queued", cancelRequested: false }
    : undefined;
  const reviewLeases: LeaseView[] = [
    ...(running > 0
      ? [
          {
            resourceKey: oracleResource,
            workType: "review",
            workItemId: null,
            holderId: null,
            expired: true,
          },
        ]
      : []),
    ...(siblingRow
      ? [
          {
            resourceKey: oracleResource,
            workType: "triage",
            workItemId: triageSiblingId,
            holderId: "oracle",
            expired: false,
          },
        ]
      : []),
    ...(otherRow
      ? [
          {
            resourceKey: otherResource,
            workType: "review",
            workItemId: otherResourceId,
            holderId: "oracle",
            expired: false,
          },
        ]
      : []),
  ];
  const reviewCancelled = [
    ...Array.from({ length: running }, (_, index) => runningReviewId(index))
      .toSorted((a, b) => b.localeCompare(a))
      .map(cancelledReview),
    ...Array.from({ length: queued }, (_, index) => queuedReviewId(index))
      .toSorted((a, b) => b.localeCompare(a))
      .map(cancelledReview),
  ];
  const siblingCancelled =
    sibling === "none"
      ? []
      : [
          {
            id: triageSiblingId,
            source: "slash",
            headSha: oracleHead,
            ackTargets:
              sibling === "ack targets"
                ? [{ kind: "pr", prNumber: 2 }]
                : [
                    { kind: "pr", prNumber: 1 },
                    sibling === "inline"
                      ? { kind: "reviewComment", commentId: 5 }
                      : { kind: "issueComment", commentId: 5 },
                  ],
            replyTarget:
              sibling === "inline"
                ? { kind: "inlineReviewThread", prNumber: 1, inReplyToCommentId: 7 }
                : { kind: "prConversation", prNumber: 1 },
          },
        ];
  const triageLeases = reviewLeases.map((lease) =>
    lease.workType === "triage"
      ? { ...lease, workItemId: null, holderId: null, expired: true }
      : lease,
  );
  return [
    {
      cancelled: reviewCancelled,
      rows: [
        ...reviewRows,
        ...(siblingRow ? [siblingRow] : []),
        ...(otherRow ? [otherRow] : []),
      ].toSorted(byId),
      leases: reviewLeases,
    },
    {
      cancelled: siblingCancelled,
      rows: [
        ...reviewRows,
        ...(siblingRow ? [{ ...siblingRow, status: "cancelled", cancelRequested: true }] : []),
        ...(otherRow ? [otherRow] : []),
      ].toSorted(byId),
      leases: triageLeases,
    },
    {
      cancelled: [
        {
          id: extraTriageId,
          source: "slash",
          headSha: oracleHead,
          ackTargets: [],
          replyTarget: { kind: "prConversation", prNumber: 1 },
        },
      ],
      rows: [
        ...reviewRows,
        ...(siblingRow ? [{ ...siblingRow, status: "cancelled", cancelRequested: true }] : []),
        ...(otherRow ? [otherRow] : []),
        { id: extraTriageId, type: "triage", status: "cancelled", cancelRequested: false },
      ].toSorted(byId),
      leases: triageLeases,
    },
  ];
}

oracleProperty({
  id: "work-item-bulk-cancel",
  owns: [
    "src/agentWork/intake/workItemRepository.ts#cancelActiveReviews",
    "src/agentWork/intake/workItemRepository.ts#cancelActiveTriage",
  ],
  law: {
    statement:
      "For every bulk cancel, only queued and running work of the requested resource and type is cancelled, every running row is asked to stop, and only the leases of cancelled rows are released.",
    authority:
      "docs/agent-work-ops.md: a new slash review cancels the previous active review and triage work; src/agentWork/intake/delivery.ts: review then triage cancel.",
    limits:
      "One resource key per call, serialized calls, and one live lease per resource and work type. Each constructed history fixes every row, so one base is enough.",
  },
  histories: {
    arbitrary: bulkCancelHistory,
    fixedSeeds: [725443],
    runs: 6,
    bases: 1,
    states: [
      "nothing selected",
      "queued review",
      "running review holder",
      "triage sibling",
      "inline triage sibling",
      "ack-target triage sibling",
      "other resource review",
    ],
    constructed: [
      {
        name: "nothing selected",
        enters: ["nothing selected"],
        build: () => ({ queued: 0, running: 0, sibling: "none", other: false }),
      },
      {
        name: "queued review",
        enters: ["queued review"],
        build: () => ({ queued: 1, running: 0, sibling: "none", other: false }),
      },
      {
        name: "running review holder",
        enters: ["running review holder"],
        build: () => ({ queued: 0, running: 1, sibling: "none", other: false }),
      },
      {
        name: "two queued and two running",
        enters: ["queued review", "running review holder"],
        build: () => ({ queued: 2, running: 2, sibling: "none", other: false }),
      },
      {
        name: "plain triage sibling",
        enters: ["triage sibling"],
        build: () => ({ queued: 1, running: 0, sibling: "plain", other: false }),
      },
      {
        name: "inline triage sibling",
        enters: ["inline triage sibling"],
        build: () => ({ queued: 1, running: 1, sibling: "inline", other: true }),
      },
      {
        name: "ack-target triage sibling",
        enters: ["ack-target triage sibling"],
        build: () => ({ queued: 0, running: 1, sibling: "ack targets", other: false }),
      },
      {
        name: "other resource review",
        enters: ["other resource review"],
        build: () => ({ queued: 1, running: 0, sibling: "none", other: true }),
      },
    ],
  },
  model: bulkCancelModel,
  driver: async ({ queued, running, sibling, other }, observe) => {
    await inOracleDatabase(async (db) => {
      for (let index = 0; index < queued; index += 1)
        await insertOracleWork(db, {
          id: queuedReviewId(index),
          status: "queued",
          reviewLens: REVIEW_LENSES[index],
        });
      for (let index = 0; index < running; index += 1)
        await insertOracleWork(db, {
          id: runningReviewId(index),
          status: "running",
          reviewLens: REVIEW_LENSES[2 + index],
        });
      if (running > 0) {
        await db.query("UPDATE agent_work_items SET execution_epoch = 3 WHERE id = $1", [
          runningReviewId(0),
        ]);
        await db.query(
          `INSERT INTO pr_actor_leases (resource_key, work_type, work_item_id, holder_id, expires_at, lease_epoch)
          VALUES ($1,'review',$2,'oracle',now() + interval '60 seconds',3)`,
          [oracleResource, runningReviewId(0)],
        );
      }
      if (sibling !== "none") {
        const payload =
          sibling === "inline"
            ? inlineSiblingPayload
            : sibling === "ack targets"
              ? ackTargetSiblingPayload
              : triageSiblingPayload;
        await insertOracleWork(db, {
          id: triageSiblingId,
          type: "triage",
          status: "running",
          payload,
        });
        await db.query("UPDATE agent_work_items SET execution_epoch = 9 WHERE id = $1", [
          triageSiblingId,
        ]);
        await db.query(
          `INSERT INTO pr_actor_leases (resource_key, work_type, work_item_id, holder_id, expires_at, lease_epoch)
          VALUES ($1,'triage',$2,'oracle',now() + interval '60 seconds',9)`,
          [oracleResource, triageSiblingId],
        );
      }
      if (other) {
        await insertOracleWork(db, {
          id: otherResourceId,
          status: "queued",
          resource: otherResource,
        });
        await db.query("UPDATE agent_work_items SET execution_epoch = 5 WHERE id = $1", [
          otherResourceId,
        ]);
        await db.query(
          `INSERT INTO pr_actor_leases (resource_key, work_type, work_item_id, holder_id, expires_at, lease_epoch)
          VALUES ($1,'review',$2,'oracle',now() + interval '60 seconds',5)`,
          [otherResource, otherResourceId],
        );
      }
      const snapshot = async () => ({
        rows: (
          await db.query(
            `SELECT id, type, status, cancel_requested_at IS NOT NULL AS "cancelRequested"
               FROM agent_work_items ORDER BY id`,
          )
        ).rows,
        leases: (
          await db.query(
            `SELECT resource_key AS "resourceKey", work_type AS "workType",
                    work_item_id AS "workItemId", holder_id AS "holderId",
                    expires_at <= now() AS expired
               FROM pr_actor_leases ORDER BY resource_key, work_type`,
          )
        ).rows,
      });
      const client = await db.connect();
      const reviews = await cancelActiveReviews(client, oracleResource, cancelAttribution);
      observe("cancel", {
        cancelled: reviews.map(({ id, source, headSha }) => ({ id, source, headSha })),
        ...(await snapshot()),
      });
      const triage = await cancelActiveTriage(client, oracleResource, cancelAttribution, 1);
      observe("triage", { cancelled: triage, ...(await snapshot()) });
      await insertOracleWork(db, {
        id: extraTriageId,
        type: "triage",
        status: "queued",
        payload: triageSiblingPayload,
      });
      const extra = await cancelActiveTriage(client, oracleResource, cancelAttribution);
      observe("extra triage", { cancelled: extra, ...(await snapshot()) });
      if (queued === 0 && running === 0) observe("reach", "nothing selected");
      if (queued > 0) observe("reach", "queued review");
      if (running > 0) observe("reach", "running review holder");
      if (sibling === "plain") observe("reach", "triage sibling");
      if (sibling === "inline") observe("reach", "inline triage sibling");
      if (sibling === "ack targets") observe("reach", "ack-target triage sibling");
      if (other) observe("reach", "other resource review");
    });
  },
  check: (_plan, trace, expected) => {
    const find = (name: string) => trace.find((entry) => entry.checkpoint === name)?.value;
    return (
      differs("cancel", bulkCancelLaw, find("cancel"), expected[0]) ??
      differs("triage", bulkCancelLaw, find("triage"), expected[1]) ??
      differs("extra triage", bulkCancelLaw, find("extra triage"), expected[2]) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a triage sibling is cancelled with the review",
      law: bulkCancelLaw,
      history: { constructed: "plain triage sibling" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "cancel"
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  rows: [
                    {
                      id: queuedReviewId(0),
                      type: "review",
                      status: "cancelled",
                      cancelRequested: false,
                    },
                    {
                      id: triageSiblingId,
                      type: "triage",
                      status: "cancelled",
                      cancelRequested: true,
                    },
                  ],
                },
              }
            : entry,
        ),
    },
  ],
});

const livenessLaw = "live work is not swept as lost";
const workTypes = ["review", "description", "triage", "verification", "ask"] as const;
const facts = [
  "none",
  "job ID",
  "singleton",
  "payload",
  "wrong queue",
  "ended job",
  "unrelated job",
  "own lease",
  "sibling lease",
  "expired lease",
  "cancelled",
  "terminal",
  "young",
] as const;
const livenessHistory = fc.record({
  type: fc.constantFrom(...workTypes),
  running: fc.boolean(),
  fact: fc.constantFrom(...facts),
});
const leaseFacts = new Set(["own lease", "sibling lease", "expired lease"]);

oracleProperty({
  id: "work-item-sweep-liveness",
  owns: [
    "src/agentWork/workItemTransitions.ts#lostRunningWorkLivenessSql",
    "src/agentWork/workItemTransitions.ts#staleQueuedWorkLivenessSql",
    "src/agentWork/workItemStateRepository.ts#markOrphanedWorkFailed",
    "src/agentWork/workItemStateRepository.ts#markLostRunningWorkFailed",
    "src/agentWork/workItemStateRepository.ts#markStaleQueuedWorkFailed",
  ],
  law: {
    statement:
      "For every aged sweep candidate, a same-queue live job or an applicable live lease prevents a failure mark, and a cancelled or terminal row is never marked.",
    authority:
      "docs/agent-work-ops.md: lost running work and stale queued work; test/integration/staleQueuedWork.integration.test.ts.",
    limits:
      "One fact at a time against one worker row; isolated SQL does not prove multi-client lock behavior. Real SQL runs two bases so the oracle gate stays fast; every required state is constructed.",
  },
  histories: {
    arbitrary: livenessHistory,
    fixedSeeds: [725443],
    runs: 10,
    bases: 2,
    states: [...facts, ...workTypes, "queued sibling holder", "running sibling holder"],
    constructed: [
      ...facts.map((fact) => ({
        name: fact,
        enters: [fact],
        build: (base: { running: boolean }) => ({ ...base, type: "review" as const, fact }),
      })),
      ...workTypes.map((type) => ({
        name: `${type} queue`,
        enters: [type],
        build: (base: { running: boolean }) => ({ ...base, type, fact: "payload" as const }),
      })),
      {
        name: "queued sibling holder",
        enters: ["queued sibling holder"],
        build: () => ({ type: "review", fact: "sibling lease", running: false }),
      },
      {
        name: "running sibling holder",
        enters: ["running sibling holder"],
        build: () => ({ type: "review", fact: "sibling lease", running: true }),
      },
    ],
  },
  // A job identifies the item by any one matching identity. A queued leased
  // item may be blocked by a sibling on the same PR; a running item needs its own lease.
  model: ({ type, running, fact }) => {
    const protectedFacts = new Set([
      "job ID",
      "singleton",
      "payload",
      "cancelled",
      "terminal",
      "young",
    ]);
    if (type !== "ask") {
      protectedFacts.add("own lease");
      if (!running) protectedFacts.add("sibling lease");
    }
    const marked = !protectedFacts.has(fact);
    return {
      marked,
      row: {
        status: marked || fact === "terminal" ? "failed" : running ? "running" : "queued",
        last_error: marked ? (running ? "worker_lost" : "queue_delivery_lost") : null,
      },
    };
  },
  driver: async ({ type, running, fact }, observe) => {
    await inOracleDatabase(async (db) => {
      const id = oracleId(1);
      const queue = `agent-work-${type}`;
      await insertOracleWork(db, {
        id,
        type,
        status: fact === "terminal" ? "failed" : running ? "running" : "queued",
        old: fact !== "young",
        cancel: fact === "cancelled",
      });
      if (
        ["job ID", "singleton", "payload", "wrong queue", "ended job", "unrelated job"].includes(
          fact,
        )
      ) {
        const useQueue = fact === "wrong queue" ? "oracle-other" : queue;
        await db.query('SELECT pgboss.create_queue($1, \'{"policy":"standard"}\'::jsonb)', [
          useQueue,
        ]);
        await db.query(
          `INSERT INTO pgboss.job (id, name, state, singleton_key, data)
          VALUES ($1,$2,$3,$4,$5::jsonb)`,
          [
            fact === "job ID" || fact === "wrong queue" || fact === "ended job" ? id : oracleId(2),
            useQueue,
            fact === "ended job"
              ? "completed"
              : fact === "payload"
                ? "retry"
                : fact === "job ID"
                  ? "active"
                  : "created",
            fact === "singleton" ? id : null,
            JSON.stringify(fact === "payload" ? { workItemId: id } : {}),
          ],
        );
      }
      if (type !== "ask" && ["own lease", "sibling lease", "expired lease"].includes(fact)) {
        const holder = fact === "sibling lease" ? oracleId(2) : id;
        if (holder !== id) await insertOracleWork(db, { id: holder, status: "completed" });
        await db.query(
          `INSERT INTO pr_actor_leases (resource_key, work_type, work_item_id, holder_id, expires_at, lease_epoch)
          VALUES ($1,$2,$3,'oracle',CASE WHEN $4 THEN '2020-01-01'::timestamptz ELSE now() + interval '60 seconds' END,7)`,
          [oracleResource, type, holder, fact === "expired lease"],
        );
      }
      const marked = await (running
        ? markLostRunningWorkFailed(db, id, 60)
        : markStaleQueuedWorkFailed(db, id));
      const row = (
        await db.query("SELECT status, last_error FROM agent_work_items WHERE id = $1", [id])
      ).rows[0];
      observe("sweep", { marked, row });
      if (type !== "ask" || !leaseFacts.has(fact)) observe("reach", fact);
      observe("reach", type);
      if (type !== "ask" && fact === "sibling lease")
        observe("reach", running ? "running sibling holder" : "queued sibling holder");
    });
  },
  check: (_plan, trace, expected) =>
    differs("sweep", livenessLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "a payload-only retry job is overlooked",
      law: livenessLaw,
      history: { constructed: "payload" },
      corrupt: (trace, { running }) =>
        trace.map((entry) =>
          entry.checkpoint === "sweep"
            ? {
                ...entry,
                value: {
                  marked: true,
                  row: {
                    status: "failed",
                    last_error: running ? "worker_lost" : "queue_delivery_lost",
                  },
                },
              }
            : entry,
        ),
    },
  ],
});

const retryLaw = "attempts and escalation respect their bounds";
const causes = [
  "plain",
  "exhausted",
  "stale head exhausted",
  "cancelled run",
  "terminal unknown",
  "unresolved unknown",
  "invalid report",
  "access denied",
  "preflight exhausted",
  "thread resolution denied",
  "git auth failure",
  "git missing ref",
  "oversized fetch",
] as const;
type PolicyHistory = {
  retries: number;
  attempt: number;
  base: number;
  entries: number;
  fallback: boolean;
  cause: (typeof causes)[number];
};
const policyHistory = fc.record({
  retries: fc.integer({ min: 0, max: 8 }),
  attempt: fc.integer({ min: 1, max: 9 }),
  base: fc.integer({ min: 1, max: 8000 }),
  entries: fc.integer({ min: 0, max: 22 }),
  fallback: fc.boolean(),
  cause: fc.constantFrom(...causes),
});

oracleProperty({
  id: "work-item-retry-budget",
  owns: ["src/agentWork/retryPolicy.ts"],
  law: {
    statement:
      "For every supported budget and failure cause, include the initial attempt, keep terminal failures terminal, and cap added retry effort without shrinking the base.",
    authority:
      "docs/agent-work-ops.md: typed retry dispositions and bounded escalation; docs/configuration.md: retry and tool-round constants. TASK-3, 2026-12-07: retry must not shrink the base budget.",
    limits:
      "Retry counts are 0-8. Bases are positive integers through twice the 4000-round escalation cap, so the cap's non-shrinking boundary is exercised; production callers pass 4, 16, 32, or 2000 rounds, and only the 2000-round caller reaches the cap.",
  },
  histories: {
    arbitrary: policyHistory,
    fixedSeeds: [725443],
    runs: 25,
    states: [
      ...causes,
      "zero retries",
      "first attempt",
      "fallback",
      "below cap",
      "at cap",
      "above threshold",
      "base above cap on retry",
      "base at cap on retry",
      "inventory over cap",
    ],
    constructed: [
      ...causes.map((cause) => ({
        name: cause,
        enters: [cause],
        build: (base: PolicyHistory) => ({ ...base, cause }),
      })),
      {
        name: "first attempt with zero retries",
        enters: ["zero retries", "first attempt"],
        build: (base) => ({ ...base, retries: 0, attempt: 1 }),
      },
      {
        name: "fallback just below cap",
        enters: ["fallback", "below cap"],
        build: (base) => ({ ...base, attempt: 2, fallback: true, base: 1999 }),
      },
      {
        name: "exact cap",
        enters: ["at cap"],
        build: (base) => ({ ...base, attempt: 2, base: 2000 }),
      },
      {
        name: "over cap and long inventory",
        enters: ["above threshold", "inventory over cap"],
        build: (base) => ({ ...base, attempt: 2, base: 2001, entries: 11 }),
      },
      {
        name: "base already at the cap",
        enters: ["base at cap on retry"],
        build: (base) => ({ ...base, attempt: 2, base: 4000 }),
      },
      {
        name: "base already above the cap",
        enters: ["base above cap on retry"],
        build: (base) => ({ ...base, attempt: 2, base: 4001 }),
      },
    ],
  },
  // The budget counts attempts rather than retries, and only attempts after
  // the first get additional effort. The failure table comes from the runbook.
  model: ({ retries, attempt, base, entries, fallback, cause }) => ({
    attempts: retries + 1,
    disposition: {
      plain: "transient",
      exhausted: "terminal",
      "stale head exhausted": "terminal",
      "cancelled run": "terminal",
      "terminal unknown": "terminal",
      "unresolved unknown": "transient",
      "invalid report": "deterministic",
      "access denied": "terminal",
      "preflight exhausted": "terminal",
      "thread resolution denied": "terminal",
      "git auth failure": "terminal",
      "git missing ref": "terminal",
      "oversized fetch": "terminal",
    }[cause],
    escalation:
      attempt === 1
        ? undefined
        : {
            attempt,
            kinds: fallback ? ["tool_rounds", "fallback_model"] : ["tool_rounds"],
            model: fallback ? { provider: "anthropic", model: "fallback" } : undefined,
          },
    rounds: attempt === 1 || base >= 4000 ? base : base + Math.min(base, 4000 - base),
    inventory: Array.from({ length: attempt === 1 ? entries : Math.min(entries, 10) }, (_, i) => i),
  }),
  driver: ({ retries, attempt, base, entries, fallback, cause }, observe) => {
    const cfg = makeTestConfig({
      queue: { retryLimit: retries },
      models: {
        fallbackProvider: fallback ? "anthropic" : "",
        fallbackModel: fallback ? "fallback" : "",
      },
    });
    const error = {
      plain: new Error("transient"),
      exhausted: new AppError({
        domain: "agent_work",
        kind: "attempts_exhausted",
        message: "exhausted",
      }),
      "stale head exhausted": new AppError({
        domain: "review",
        kind: "stale_head_replacement_exhausted",
        message: "stale head replacement exhausted",
      }),
      "cancelled run": new AppError({
        domain: "review",
        kind: "specialist_aborted",
        message: "cancelled",
      }),
      "terminal unknown": new AppError({
        domain: "operation_intent",
        kind: "mutation_outcome_unknown",
        message: "unknown",
        context: { unknownResolution: "terminal" },
      }),
      "unresolved unknown": new AppError({
        domain: "operation_intent",
        kind: "mutation_outcome_unknown",
        message: "unknown",
      }),
      "invalid report": new AppError({
        domain: "review",
        kind: "specialist_invalid_report",
        message: "invalid",
      }),
      "access denied": new AppError({
        domain: "github",
        kind: "essential_access_denied",
        message: "denied",
      }),
      "preflight exhausted": new AppError({
        domain: "github",
        kind: "preflight_exhausted",
        message: "preflight exhausted",
      }),
      "thread resolution denied": new AppError({
        domain: "github",
        kind: "review_thread_resolution_denied",
        message: "thread resolution denied",
      }),
      "git auth failure": new AppError({
        domain: "pr_workspace",
        kind: "git_failed",
        message: "git auth failed",
        context: { failureKind: "auth" },
      }),
      "git missing ref": new AppError({
        domain: "pr_workspace",
        kind: "git_failed",
        message: "git ref missing",
        context: { failureKind: "missing_ref" },
      }),
      "oversized fetch": new AppError({
        domain: "pr_workspace",
        kind: "fetch_too_large",
        message: "fetch exceeds configured bound",
      }),
    }[cause];
    const escalation = escalationForAttempt(attempt, cfg);
    observe("policy", {
      attempts: maxAttempts(cfg),
      disposition: retryDispositionFor(error),
      escalation,
      rounds: escalatedToolRounds(base, escalation),
      inventory: escalatedVerificationInventory(
        Array.from({ length: entries }, (_, i) => i),
        escalation,
      ),
    });
    observe("reach", cause);
    if (retries === 0) observe("reach", "zero retries");
    if (attempt === 1) observe("reach", "first attempt");
    if (attempt > 1 && fallback) observe("reach", "fallback");
    if (base === 1999) observe("reach", "below cap");
    if (base === 2000) observe("reach", "at cap");
    if (base > 2000) observe("reach", "above threshold");
    if (attempt > 1 && base === 4000) observe("reach", "base at cap on retry");
    if (attempt > 1 && base > 4000) observe("reach", "base above cap on retry");
    if (entries > 10) observe("reach", "inventory over cap");
  },
  check: (_plan, trace, expected) => differs("policy", retryLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "zero retries accidentally forbids the first attempt",
      law: retryLaw,
      history: { constructed: "first attempt with zero retries" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "policy"
            ? { ...entry, value: { ...(entry.value as object), attempts: 0 } }
            : entry,
        ),
    },
    {
      name: "escalation takes away a round from the base",
      law: retryLaw,
      history: { constructed: "base already above the cap" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "policy"
            ? { ...entry, value: { ...(entry.value as object), rounds: 4000 } }
            : entry,
        ),
    },
  ],
});
