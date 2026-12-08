/**
 * This oracle owns the durable review artifact store. It checks
 * `openReviewArtifactStore(...).save` and `.load` against the 1 MiB
 * per-work-item budget, the 8 KiB prepared-decision reserve, the lease and
 * execution fence, and the input binding that makes a stored artifact
 * replayable. It owns
 * `src/agentWork/reviewArtifactRepository.ts#openReviewArtifactStore`.
 *
 * ```ts
 * await store.save(briefEnvelope) // → "stored": one row with the lease still held
 * await store.save(briefEnvelope) // → "existing": identical content is reused
 * await store.save(changedEnvelope) // → error: conflicting content for the same key
 * await store.load("final-summary") // → the stored envelope, or null
 * ```
 *
 * A write is a fenced act, not a file append. The lease can move between the
 * moment a run decides to cache and the moment it writes, so the store
 * re-checks the lease, the work item, and the execution epoch inside the
 * transaction. The store also has to spend its fixed byte budget up front:
 * a prepared decision reserves room for settlement, and settlement gives that
 * room back.
 *
 * For every artifact write, a missing or expired lease, a stale execution
 * epoch, an inactive or cancelled work item (or a lease whose work item no
 * longer exists), or a changed run identity stops the write before it can
 * insert a row. Each refusal carries the operator message and the context an
 * operator reads, and the oracle asserts both, so a refusal that loses its
 * work item id, its expected epoch, or its reason is not silently accepted.
 * For every artifact write, identical existing content is reused, conflicting
 * content for the same logical key is an error, an unreadable existing row is
 * incompatible, and a write that would exceed the 1 MiB budget returns
 * capacity instead of storing. For every publication decision, settlement
 * requires the prepared artifact with the matching decision id and hash and
 * the 8 KiB reserve; a later prepared decision requires the previous decision
 * settled. For every stored row, a read returns the envelope only under the
 * binding that wrote it and only when every dependency exists, precedes it,
 * matches its hash, and the walk stays within budget.
 *
 * The model simulates the row table and the ordered guard checks from the
 * stated contract only, including the exact refusal messages and context. The
 * driver runs the real store against isolated PGlite with every checked-in
 * migration, seeds only the state a history names, and observes the returned
 * value (or refusal) plus the resulting rows. It does not observe row creation
 * time, PostgreSQL lock waits, or GitHub behavior. The two contracts this
 * oracle does not own are the input fingerprint encoding
 * (`reviewRecoveryInputDigest` / `createReviewArtifactBinding`, owned by
 * `findingPipelineAndRecovery.oracle.ts`) and the envelope schema
 * (`reviewArtifacts.ts#createReviewArtifactEnvelope`, exercised here only as
 * the value a caller hands the store).
 */

import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import type { Pool } from "pg";
import {
  openReviewArtifactStore,
  REVIEW_ARTIFACT_BUDGET_BYTES,
  REVIEW_SETTLEMENT_RESERVE_BYTES,
} from "../src/agentWork/reviewArtifactRepository.ts";
import { isAppError } from "../src/errors/appError.ts";
import { errorMessage } from "../src/errors/errorMessage.ts";
import {
  createReviewArtifactBinding,
  createReviewArtifactEnvelope,
  encodeReviewArtifact,
  reviewArtifactHash,
  type ReviewArtifactEnvelope,
} from "../src/review/recovery/reviewArtifacts.ts";
import { makeReviewPayload } from "../test/helpers/reviewPayloadFactory.ts";
import { inOracleDatabase } from "./oracleDatabase.ts";

type Generated<A> = A extends fc.Arbitrary<infer T> ? T : never;

const seed = 13132026;
const workItemId = "00000000-0000-4000-8000-000000000012";
const headSha = "c".repeat(40);
const baseSha = "a".repeat(40);
const otherHeadSha = "d".repeat(40);
const inputDigest = "a".repeat(64);
const identity = {
  workItemId,
  resourceKey: "oracle/review#1",
  owner: "oracle",
  repo: "review",
  prNumber: 1,
  installationId: 1,
  mode: "review" as const,
  headSha,
  baseSha,
};
const binding = createReviewArtifactBinding(identity, inputDigest);
const otherBinding = createReviewArtifactBinding(
  { ...identity, headSha: otherHeadSha },
  inputDigest,
);
const brief = {
  prIntent: "Verify the artifact store.",
  architectureNotes: "",
  riskAreas: [],
  fileMap: "",
  specialistFocus: { correctness: "", security: "", quality: "", tests: "" },
};
const fillerOrder = 999_999;

type ArtifactRowView = { logicalKey: string; kind: string; reserved: number };

/** The operator-facing refusal a store call throws. */
type Refusal = {
  code: string;
  message: string;
  context: Record<string, unknown>;
};

type WriteOutcome =
  | "stored"
  | "existing"
  | "capacity"
  | "incompatible"
  | Refusal
  | { thrown: string };
type WriteObservation = { outcome: WriteOutcome; rows: ArtifactRowView[] };
type ReadObservation = { loaded: string | null; thrown: string | null };

const refusals = {
  numericEpoch: {
    code: "agent_work.pr_actor_lease_lost",
    message: "Review artifact writes require a numeric execution epoch",
    context: { workItemId },
  },
  aborted: {
    code: "agent_work.execution_aborted",
    message: "Review artifact write stopped because the work is no longer active",
    context: { workItemId },
  },
  epochMoved: (leaseEpoch: number) => ({
    code: "agent_work.pr_actor_lease_lost",
    message: "Review artifact execution epoch no longer matches",
    context: { workItemId, leaseEpoch },
  }),
  leaseLost: (leaseEpoch: number) => ({
    code: "agent_work.pr_actor_lease_lost",
    message: "PR actor lease is no longer held by this execution",
    context: { workItemId, leaseEpoch },
  }),
  invalidDetail: (reason: string) => ({
    code: "publish_store.invalid_detail",
    message: "Review recovery artifact violates its storage contract",
    context: { reason },
  }),
};

const briefRow: ArtifactRowView = { logicalKey: "brief", kind: "brief", reserved: 0 };
const fillerRow: ArtifactRowView = { logicalKey: "filler", kind: "brief", reserved: 0 };
const summaryRow: ArtifactRowView = {
  logicalKey: "final-summary",
  kind: "final_summary",
  reserved: 0,
};
const preparedRow = (sequence: number, reserved = REVIEW_SETTLEMENT_RESERVE_BYTES) => ({
  logicalKey: `decision/${sequence}/prepared`,
  kind: "publication_prepared",
  reserved,
});
const settledRow = (sequence: number) => ({
  logicalKey: `decision/${sequence}/settled`,
  kind: "publication_settled",
  reserved: 0,
});

function rowsOf(...rows: ArtifactRowView[]) {
  return rows.toSorted((a, b) =>
    a.logicalKey < b.logicalKey ? -1 : a.logicalKey > b.logicalKey ? 1 : 0,
  );
}

function bytesOf(envelope: ReviewArtifactEnvelope) {
  return Buffer.byteLength(encodeReviewArtifact(envelope), "utf8");
}

function refusalOf(error: unknown) {
  const refusal: Refusal | { thrown: string } = isAppError(error)
    ? { code: error.code, message: error.message, context: error.context }
    : { thrown: errorMessage(error) };
  return refusal;
}

async function artifactRows(db: Pool) {
  const result = await db.query<{
    logical_key: string;
    kind: string;
    reserved_bytes: number;
  }>(
    `SELECT logical_key, kind, reserved_bytes
       FROM review_run_artifacts WHERE work_item_id = $1 ORDER BY logical_key`,
    [workItemId],
  );
  return result.rows.map((row) => ({
    logicalKey: row.logical_key,
    kind: row.kind,
    reserved: row.reserved_bytes,
  }));
}

async function seedRow(
  db: Pool,
  row: {
    logicalKey: string;
    order: number;
    kind: string;
    envelope: string;
    payloadHash: string;
    inputFingerprint?: string;
    reserved?: number;
    preparedKey?: string | null;
  },
) {
  await db.query(
    `INSERT INTO review_run_artifacts
       (work_item_id, logical_key, artifact_order, kind, input_fingerprint, payload_hash,
        envelope, reserved_bytes, prepared_key)
     VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      workItemId,
      row.logicalKey,
      row.order,
      row.kind,
      row.inputFingerprint ?? binding.inputFingerprint,
      row.payloadHash,
      row.envelope,
      row.reserved ?? 0,
      row.preparedKey ?? null,
    ],
  );
}

async function seedEnvelope(
  db: Pool,
  envelope: ReviewArtifactEnvelope,
  options: { reserved?: number; preparedKey?: string | null } = {},
) {
  await seedRow(db, {
    logicalKey: envelope.logicalKey,
    order: envelope.order,
    kind: envelope.artifact.kind,
    envelope: encodeReviewArtifact(envelope),
    payloadHash: reviewArtifactHash(envelope),
    reserved: options.reserved,
    preparedKey: options.preparedKey,
  });
}

/** A row whose only role is to spend store bytes; its envelope is not an artifact. */
async function seedFiller(db: Pool, bytes: number) {
  const overhead = Buffer.byteLength(JSON.stringify({ pad: "" }), "utf8");
  const envelope = JSON.stringify({ pad: "x".repeat(Math.max(0, bytes - overhead)) });
  await seedRow(db, {
    logicalKey: "filler",
    order: fillerOrder,
    kind: "brief",
    envelope,
    payloadHash: "b".repeat(64),
  });
}

function briefEnvelope(tag: string) {
  return createReviewArtifactEnvelope(binding, {
    kind: "brief",
    brief: { ...brief, prIntent: `Verify ${tag}.` },
  });
}

/**
 * A decodable brief of exactly `targetBytes` bytes. The driver needs an
 * artifact of a chosen size to stand at a budget boundary, and each character
 * of the tail path adds exactly one encoded byte.
 */
function sizedBrief(tag: string, targetBytes: number) {
  const build = (paths: string[]) =>
    createReviewArtifactEnvelope(binding, {
      kind: "brief",
      brief: { ...brief, prIntent: `Verify ${tag}.` },
      openedPaths: paths,
    });
  const paths: string[] = [];
  let tail = 1;
  for (let attempt = 0; attempt < 700; attempt += 1) {
    const envelope = build([...paths, `src/bulk/${"a".repeat(tail)}.ts`]);
    const bytes = bytesOf(envelope);
    if (bytes === targetBytes) return envelope;
    const delta = targetBytes - bytes;
    if (tail + delta >= 1 && tail + delta <= 4_000) {
      tail += delta;
      continue;
    }
    if (delta > 0) {
      paths.push(`src/bulk/${"a".repeat(4_000)}.ts`);
      tail = 1;
      continue;
    }
    tail = 1;
  }
  throw new Error(`could not build a ${targetBytes} byte brief`);
}

function summaryEnvelope(dependencies: { logicalKey: string; payloadHash: string }[]) {
  return createReviewArtifactEnvelope(binding, {
    kind: "final_summary",
    payload: makeReviewPayload(),
    dependencies,
  });
}

function preparedEnvelope(sequence: number, tag: string, decisionId = "decision-save") {
  return createReviewArtifactEnvelope(binding, {
    kind: "publication_prepared",
    sequence,
    decisionId,
    operationKey: `operation-${tag}`,
    payload: makeReviewPayload(),
    dependencies: [],
  });
}

function settledEnvelope(sequence: number, decisionId: string, preparedHash: string) {
  return createReviewArtifactEnvelope(binding, {
    kind: "publication_settled",
    sequence,
    decisionId,
    preparedHash,
    outcome: "accepted",
  });
}

async function saveOutcome(store: ReturnType<typeof openReviewArtifactStore>, envelope: unknown) {
  let observation: WriteObservation;
  try {
    observation = { outcome: await store.save(envelope), rows: [] };
  } catch (error) {
    observation = { outcome: refusalOf(error), rows: [] };
  }
  return observation;
}

async function observedWrite(
  db: Pool,
  store: ReturnType<typeof openReviewArtifactStore>,
  envelope: unknown,
) {
  const outcome = await saveOutcome(store, envelope);
  const observation: WriteObservation = { outcome: outcome.outcome, rows: await artifactRows(db) };
  return observation;
}

async function loadOutcome(store: ReturnType<typeof openReviewArtifactStore>, logicalKey: string) {
  try {
    const envelope: unknown = await store.load(logicalKey);
    return {
      loaded:
        envelope === undefined
          ? "undefined"
          : envelope === null
            ? null
            : (envelope as ReviewArtifactEnvelope).artifact.kind,
      thrown: null,
    } satisfies ReadObservation;
  } catch (error) {
    return { loaded: null, thrown: errorMessage(error) } satisfies ReadObservation;
  }
}

type FencePlan = {
  lease: "held" | "missing" | "expired";
  epoch: "current" | "stale" | "null" | "zero" | "negative" | "fractional";
  run: "running" | "cancelled" | "completed";
  workItem: "present" | "missing";
  identity:
    | "match"
    | "type"
    | "lens"
    | "resource"
    | "owner"
    | "repo"
    | "pull"
    | "installation"
    | "head";
  tag: string;
};
const epochArgument: Record<FencePlan["epoch"], number | null> = {
  current: 5,
  stale: 5,
  null: null,
  zero: 0,
  negative: -1,
  fractional: 1.5,
};

async function installRun(db: Pool, plan: FencePlan) {
  if (plan.workItem === "present") {
    const item = {
      type: "review",
      reviewLens: "review",
      resourceKey: identity.resourceKey,
      owner: identity.owner,
      repo: identity.repo,
      prNumber: 1,
      installationId: 1,
      headSha,
    };
    if (plan.identity === "type") item.type = "ask";
    if (plan.identity === "lens") item.reviewLens = "review-security";
    if (plan.identity === "resource") item.resourceKey = "oracle/other#2";
    if (plan.identity === "owner") item.owner = "other-owner";
    if (plan.identity === "repo") item.repo = "other-repo";
    if (plan.identity === "pull") item.prNumber = 2;
    if (plan.identity === "installation") item.installationId = 2;
    if (plan.identity === "head") item.headSha = otherHeadSha;
    await db.query(
      `INSERT INTO agent_work_items
         (id, type, source, status, owner, repo, pr_number, installation_id, head_sha,
          review_lens, resource_key, execution_epoch, cancel_requested_at)
       VALUES ($1::uuid, $2, 'auto', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        workItemId,
        item.type,
        plan.run === "completed" ? "completed" : "running",
        item.owner,
        item.repo,
        item.prNumber,
        item.installationId,
        item.headSha,
        item.reviewLens,
        item.resourceKey,
        plan.epoch === "stale" ? 6 : 5,
        plan.run === "cancelled" ? new Date() : null,
      ],
    );
  }
  if (plan.lease !== "missing") {
    await db.query(
      `INSERT INTO pr_actor_leases (resource_key, work_type, lease_epoch, work_item_id, expires_at)
       VALUES ($1, 'review', 5, $2::uuid,
               CASE WHEN $3 THEN now() - interval '1 minute' ELSE now() + interval '5 minutes' END)`,
      [identity.resourceKey, workItemId, plan.lease === "expired"],
    );
  }
  return epochArgument[plan.epoch];
}

const fenceLease = { held: "held lease", missing: "missing lease", expired: "expired lease" };
const fenceEpoch = {
  current: "current epoch",
  stale: "stale epoch",
  null: "null epoch",
  zero: "zero epoch",
  negative: "negative epoch",
  fractional: "fractional epoch",
};
const fenceRun = { running: "running", cancelled: "cancelled", completed: "completed" };
const fenceWorkItem = { present: "work item present", missing: "work item missing" };
const fenceIdentity = {
  match: "matching identity",
  type: "work type differs",
  lens: "review lens differs",
  resource: "resource key differs",
  owner: "owner differs",
  repo: "repo differs",
  pull: "pull number differs",
  installation: "installation differs",
  head: "head sha differs",
};
const fenceStates = [
  ...Object.values(fenceLease),
  ...Object.values(fenceEpoch),
  ...Object.values(fenceRun),
  ...Object.values(fenceWorkItem),
  ...Object.values(fenceIdentity),
] as const;
const healthyFence: FencePlan = {
  lease: "held",
  epoch: "current",
  run: "running",
  workItem: "present",
  identity: "match",
  tag: "healthy",
};
const fenceHistories = fc.record({
  lease: fc.constantFrom(...(Object.keys(fenceLease) as FencePlan["lease"][])),
  epoch: fc.constantFrom(...(Object.keys(fenceEpoch) as FencePlan["epoch"][])),
  run: fc.constantFrom(...(Object.keys(fenceRun) as FencePlan["run"][])),
  workItem: fc.constantFrom(...(Object.keys(fenceWorkItem) as FencePlan["workItem"][])),
  identity: fc.constantFrom(...(Object.keys(fenceIdentity) as FencePlan["identity"][])),
  tag: fc.string({ unit: "grapheme-ascii", maxLength: 8 }),
});
const fenceLaw = "a lost lease, stale epoch or changed run stops a write";

function fenceReach(plan: FencePlan) {
  return [
    fenceLease[plan.lease],
    fenceEpoch[plan.epoch],
    fenceRun[plan.run],
    fenceWorkItem[plan.workItem],
    fenceIdentity[plan.identity],
  ];
}

oracleProperty({
  id: "review-artifact-write-fencing",
  owns: ["src/agentWork/reviewArtifactRepository.ts#openReviewArtifactStore"],
  law: {
    statement:
      "For every artifact write, a missing or expired lease, a cancelled or completed run, a missing work item, a missing or expired execution epoch, a stale execution epoch, or a changed run identity stops the write before any row appears, with the operator message and context names in the contract.",
    authority:
      "docs/agent-work-ops.md § Validated review artifact recovery: a lost lease stops the write, and migration 022 fences runs by execution epoch. The refusal messages are the operator diagnostics that name the work item and the expected epoch.",
    limits:
      "One work item and one lease row. The lease lock's PostgreSQL wait behavior is outside this law; a work item that disappears during the transaction is not simulated.",
  },
  histories: {
    arbitrary: fenceHistories,
    runs: 25,
    bases: 1,
    fixedSeeds: [seed],
    states: fenceStates,
    constructed: [
      {
        name: "held lease stores",
        enters: fenceReach(healthyFence),
        build: (base: FencePlan) => ({ ...base, ...healthyFence, tag: base.tag }),
      },
      {
        name: "missing lease stops the write",
        enters: [
          "missing lease",
          "current epoch",
          "running",
          "work item present",
          "matching identity",
        ],
        build: (base: FencePlan) => ({ ...base, ...healthyFence, lease: "missing", tag: base.tag }),
      },
      {
        name: "expired lease stops the write",
        enters: [
          "expired lease",
          "current epoch",
          "running",
          "work item present",
          "matching identity",
        ],
        build: (base: FencePlan) => ({ ...base, ...healthyFence, lease: "expired", tag: base.tag }),
      },
      {
        name: "a lease without its work item stops the write",
        enters: [
          "held lease",
          "current epoch",
          "running",
          "work item missing",
          "matching identity",
        ],
        build: (base: FencePlan) => ({
          ...base,
          ...healthyFence,
          workItem: "missing",
          tag: base.tag,
        }),
      },
      {
        name: "cancelled run stops the write",
        enters: [
          "held lease",
          "current epoch",
          "cancelled",
          "work item present",
          "matching identity",
        ],
        build: (base: FencePlan) => ({ ...base, ...healthyFence, run: "cancelled", tag: base.tag }),
      },
      {
        name: "completed run stops the write",
        enters: [
          "held lease",
          "current epoch",
          "completed",
          "work item present",
          "matching identity",
        ],
        build: (base: FencePlan) => ({ ...base, ...healthyFence, run: "completed", tag: base.tag }),
      },
      {
        name: "stale execution epoch stops the write",
        enters: ["held lease", "stale epoch", "running", "work item present", "matching identity"],
        build: (base: FencePlan) => ({ ...base, ...healthyFence, epoch: "stale", tag: base.tag }),
      },
      {
        name: "missing execution epoch stops the write",
        enters: ["held lease", "null epoch", "running", "work item present", "matching identity"],
        build: (base: FencePlan) => ({ ...base, ...healthyFence, epoch: "null", tag: base.tag }),
      },
      {
        name: "zero execution epoch stops the write",
        enters: ["held lease", "zero epoch", "running", "work item present", "matching identity"],
        build: (base: FencePlan) => ({ ...base, ...healthyFence, epoch: "zero", tag: base.tag }),
      },
      {
        name: "negative execution epoch stops the write",
        enters: [
          "held lease",
          "negative epoch",
          "running",
          "work item present",
          "matching identity",
        ],
        build: (base: FencePlan) => ({
          ...base,
          ...healthyFence,
          epoch: "negative",
          tag: base.tag,
        }),
      },
      {
        name: "fractional execution epoch stops the write",
        enters: [
          "held lease",
          "fractional epoch",
          "running",
          "work item present",
          "matching identity",
        ],
        build: (base: FencePlan) => ({
          ...base,
          ...healthyFence,
          epoch: "fractional",
          tag: base.tag,
        }),
      },
      ...(Object.keys(fenceIdentity) as FencePlan["identity"][])
        .filter((variant) => variant !== "match")
        .map((variant) => ({
          name: `changed ${variant} identity stops the write`,
          enters: [
            "held lease",
            "current epoch",
            "running",
            "work item present",
            fenceIdentity[variant],
          ] as const,
          build: (base: FencePlan) => ({
            ...base,
            ...healthyFence,
            identity: variant,
            tag: base.tag,
          }),
        })),
    ],
  },
  // The guard order follows the store: epoch argument, lease row, work item and
  // run state, execution epoch, then run identity.
  model: (plan: FencePlan) => {
    const epoch = epochArgument[plan.epoch];
    const outcome: WriteOutcome =
      epoch === null || !Number.isSafeInteger(epoch) || epoch <= 0
        ? refusals.numericEpoch
        : plan.lease !== "held"
          ? refusals.leaseLost(5)
          : plan.workItem === "missing" || plan.run !== "running"
            ? refusals.aborted
            : plan.epoch === "stale"
              ? refusals.epochMoved(5)
              : plan.identity !== "match"
                ? refusals.invalidDetail("artifact_identity")
                : "stored";
    return {
      outcome,
      rows: outcome === "stored" ? [briefRow] : [],
    };
  },
  driver: async (plan, observe) => {
    await inOracleDatabase(async (db) => {
      const epoch = await installRun(db, plan);
      const frame = createReviewArtifactEnvelope(binding, {
        kind: "brief",
        brief: { ...brief, prIntent: `Verify ${plan.tag}.` },
      });
      observe("write", await observedWrite(db, openReviewArtifactStore(db, binding, epoch), frame));
      for (const state of fenceReach(plan)) observe("reach", state);
    });
  },
  check: (_plan, trace, expected) =>
    differs(
      "write",
      fenceLaw,
      trace.find((entry) => entry.checkpoint === "write")?.value,
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: "an expired lease still writes",
      law: fenceLaw,
      history: { constructed: "expired lease stops the write" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "write"
            ? { ...entry, value: { outcome: "stored", rows: [briefRow] } }
            : entry,
        ),
    },
  ],
});

type ReuseScenario =
  | "first write"
  | "identical content"
  | "conflicting content"
  | "spaced envelope text"
  | "unreadable row"
  | "satisfied dependency"
  | "identical content with missing dependency"
  | "wrong dependency hash"
  | "duplicate dependency"
  | "self dependency"
  | "last bytes are capacity"
  | "exact fit stores"
  | "dependency walk over budget"
  | "invalid envelope"
  | "foreign binding";
const reuseScenarios = [
  "first write",
  "identical content",
  "conflicting content",
  "spaced envelope text",
  "unreadable row",
  "satisfied dependency",
  "identical content with missing dependency",
  "wrong dependency hash",
  "duplicate dependency",
  "self dependency",
  "last bytes are capacity",
  "exact fit stores",
  "dependency walk over budget",
  "invalid envelope",
  "foreign binding",
] as const satisfies readonly ReuseScenario[];
const reuseStates = reuseScenarios;
const reuseHistories = fc.record({
  scenario: fc.constantFrom(...reuseScenarios),
  tag: fc.string({ unit: "grapheme-ascii", maxLength: 8 }),
});
type ReusePlan = Generated<typeof reuseHistories>;
const reuseLaw = "identical content is reused, conflicts and capacity are refused";

function reuseResult(scenario: ReuseScenario) {
  const result = reuseExpectation(scenario);
  return result;
}

function reuseExpectation(scenario: ReuseScenario) {
  switch (scenario) {
    case "first write":
      return { outcome: "stored", rows: [briefRow] } satisfies WriteObservation;
    case "identical content":
      return { outcome: "existing", rows: [briefRow] } satisfies WriteObservation;
    case "conflicting content":
    case "spaced envelope text":
      return {
        outcome: refusals.invalidDetail("artifact_conflict"),
        rows: [briefRow],
      } satisfies WriteObservation;
    case "unreadable row":
      return { outcome: "incompatible", rows: [briefRow] } satisfies WriteObservation;
    case "satisfied dependency":
      return { outcome: "stored", rows: rowsOf(briefRow, summaryRow) } satisfies WriteObservation;
    case "identical content with missing dependency":
      return { outcome: "incompatible", rows: [summaryRow] } satisfies WriteObservation;
    case "wrong dependency hash":
    case "duplicate dependency":
      return {
        outcome: refusals.invalidDetail("artifact_dependency"),
        rows: [briefRow],
      } satisfies WriteObservation;
    case "self dependency":
      return {
        outcome: refusals.invalidDetail("artifact_dependency"),
        rows: [],
      } satisfies WriteObservation;
    case "last bytes are capacity":
      return { outcome: "capacity", rows: [fillerRow] } satisfies WriteObservation;
    case "dependency walk over budget":
      return { outcome: "capacity", rows: [briefRow] } satisfies WriteObservation;
    case "exact fit stores":
      return { outcome: "stored", rows: rowsOf(briefRow, fillerRow) } satisfies WriteObservation;
    case "invalid envelope":
      return {
        outcome: refusals.invalidDetail("artifact_schema"),
        rows: [],
      } satisfies WriteObservation;
    case "foreign binding":
      return {
        outcome: refusals.invalidDetail("artifact_identity"),
        rows: [],
      } satisfies WriteObservation;
    default: {
      const unhandled: never = scenario;
      return unhandled;
    }
  }
}

oracleProperty({
  id: "review-artifact-write-reuse",
  owns: ["src/agentWork/reviewArtifactRepository.ts#openReviewArtifactStore"],
  law: {
    statement:
      "For every artifact write, a value that is not an envelope and an envelope from another binding are refused by name, identical existing content is reused, conflicting content for the same logical key is an error, an unreadable existing row is incompatible, and a write that would exceed the 1 MiB store (including its dependency walk) returns capacity — an exact fit still stores.",
    authority:
      "docs/agent-work-ops.md § Validated review artifact recovery: identical keys are reused, conflicting content is an error, and the store is 1 MiB per work item.",
    limits:
      "One existing row and one dependency chain per history. The store's schema and fingerprint encodings are inputs here, not judged. A dependency whose order equals its dependent's is not constructible because one work item stores one artifact per order and the self dependency's hash cannot be a fixed point.",
  },
  histories: {
    arbitrary: reuseHistories,
    runs: 14,
    bases: 1,
    fixedSeeds: [seed],
    states: reuseStates,
    constructed: reuseScenarios.map((scenario) => ({
      name: scenario,
      enters: [scenario],
      build: (base: ReusePlan) => ({ ...base, scenario }),
    })),
  },
  model: ({ scenario }) => reuseResult(scenario),
  driver: async (plan, observe) => {
    await inOracleDatabase(async (db) => {
      await installRun(db, healthyFence);
      const store = openReviewArtifactStore(db, binding, 5);
      const frame = briefEnvelope(plan.tag);
      let target: unknown = frame;
      switch (plan.scenario) {
        case "identical content":
          await seedEnvelope(db, frame);
          break;
        case "conflicting content":
          await seedEnvelope(
            db,
            createReviewArtifactEnvelope(binding, {
              kind: "brief",
              brief: { ...brief, prIntent: `Other ${plan.tag}.` },
            }),
          );
          break;
        case "spaced envelope text":
          await seedRow(db, {
            logicalKey: frame.logicalKey,
            order: frame.order,
            kind: frame.artifact.kind,
            envelope: `${encodeReviewArtifact(frame)} `,
            payloadHash: reviewArtifactHash(frame),
          });
          break;
        case "unreadable row":
          await seedRow(db, {
            logicalKey: frame.logicalKey,
            order: frame.order,
            kind: frame.artifact.kind,
            envelope: "{}",
            payloadHash: reviewArtifactHash(frame),
          });
          break;
        case "satisfied dependency": {
          const dependency = briefEnvelope(plan.tag);
          await seedEnvelope(db, dependency);
          target = summaryEnvelope([
            { logicalKey: "brief", payloadHash: reviewArtifactHash(dependency) },
          ]);
          break;
        }
        case "identical content with missing dependency": {
          const missing = summaryEnvelope([{ logicalKey: "brief", payloadHash: "c".repeat(64) }]);
          await seedEnvelope(db, missing);
          target = missing;
          break;
        }
        case "wrong dependency hash": {
          await seedEnvelope(db, briefEnvelope(plan.tag));
          target = summaryEnvelope([{ logicalKey: "brief", payloadHash: "c".repeat(64) }]);
          break;
        }
        case "duplicate dependency": {
          const dependency = briefEnvelope(plan.tag);
          await seedEnvelope(db, dependency);
          const link = { logicalKey: "brief", payloadHash: reviewArtifactHash(dependency) };
          target = summaryEnvelope([link, link]);
          break;
        }
        case "self dependency":
          target = summaryEnvelope([{ logicalKey: "final-summary", payloadHash: "c".repeat(64) }]);
          break;
        case "last bytes are capacity":
          await seedFiller(db, REVIEW_ARTIFACT_BUDGET_BYTES - bytesOf(frame) + 1);
          break;
        case "exact fit stores":
          await seedFiller(db, REVIEW_ARTIFACT_BUDGET_BYTES - bytesOf(frame));
          break;
        case "dependency walk over budget": {
          const draft = summaryEnvelope([{ logicalKey: "brief", payloadHash: "c".repeat(64) }]);
          const dependency = sizedBrief(
            plan.tag,
            REVIEW_ARTIFACT_BUDGET_BYTES - bytesOf(draft) + 1,
          );
          await seedEnvelope(db, dependency);
          target = summaryEnvelope([
            { logicalKey: "brief", payloadHash: reviewArtifactHash(dependency) },
          ]);
          break;
        }
        case "invalid envelope":
          target = { schemaVersion: 8 };
          break;
        case "foreign binding":
          target = createReviewArtifactEnvelope(otherBinding, {
            kind: "brief",
            brief: { ...brief, prIntent: `Foreign ${plan.tag}.` },
          });
          break;
        default:
          break;
      }
      observe("write", await observedWrite(db, store, target));
      observe("reach", plan.scenario);
    });
  },
  check: (_plan, trace, expected) =>
    differs(
      "write",
      reuseLaw,
      trace.find((entry) => entry.checkpoint === "write")?.value,
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: "conflicting content overwrites the row",
      law: reuseLaw,
      history: { constructed: "conflicting content" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "write"
            ? { ...entry, value: { outcome: "existing", rows: [briefRow] } }
            : entry,
        ),
    },
  ],
});

type DecisionScenario =
  | "first prepared"
  | "prepared exact fit"
  | "prepared budget edge"
  | "prepared walk over budget"
  | "prepared settlement read over budget"
  | "prepared settlement link over budget"
  | "later dependency is refused"
  | "later prepared missing prior"
  | "later prepared after prior"
  | "later prepared with broken prior link"
  | "later prepared with broken prior dependency"
  | "settlement stores"
  | "settlement with corrupt prepared row"
  | "settlement with decision mismatch"
  | "settlement with hash mismatch"
  | "settlement with zero reserve"
  | "settlement at the reserve boundary"
  | "settlement with broken prepared dependency";
const decisionScenarios = [
  "first prepared",
  "prepared exact fit",
  "prepared budget edge",
  "prepared walk over budget",
  "prepared settlement read over budget",
  "prepared settlement link over budget",
  "later dependency is refused",
  "later prepared missing prior",
  "later prepared after prior",
  "later prepared with broken prior link",
  "later prepared with broken prior dependency",
  "settlement stores",
  "settlement with corrupt prepared row",
  "settlement with decision mismatch",
  "settlement with hash mismatch",
  "settlement with zero reserve",
  "settlement at the reserve boundary",
  "settlement with broken prepared dependency",
] as const satisfies readonly DecisionScenario[];
const decisionStates = decisionScenarios;
const decisionHistories = fc.record({
  scenario: fc.constantFrom(...decisionScenarios),
  tag: fc.string({ unit: "grapheme-ascii", maxLength: 8 }),
});
type DecisionPlan = Generated<typeof decisionHistories>;
const decisionLaw = "settlement follows its prepared decision and returns its reserve";

function decisionResult(scenario: DecisionScenario) {
  switch (scenario) {
    case "first prepared":
      return { outcome: "stored", rows: [preparedRow(0)] } satisfies WriteObservation;
    case "prepared exact fit":
      return {
        outcome: "stored",
        rows: rowsOf(preparedRow(0), fillerRow),
      } satisfies WriteObservation;
    case "prepared budget edge":
      return { outcome: "capacity", rows: [fillerRow] } satisfies WriteObservation;
    case "prepared walk over budget":
    case "prepared settlement read over budget":
    case "prepared settlement link over budget":
      return {
        outcome: "capacity",
        rows:
          scenario === "prepared walk over budget"
            ? [briefRow]
            : rowsOf(briefRow, preparedRow(0), settledRow(0)),
      } satisfies WriteObservation;
    case "later dependency is refused":
      return {
        outcome: refusals.invalidDetail("artifact_dependency"),
        rows: [summaryRow],
      } satisfies WriteObservation;
    case "later prepared missing prior":
      return {
        outcome: refusals.invalidDetail("decision_order"),
        rows: [],
      } satisfies WriteObservation;
    case "later prepared after prior":
      return {
        outcome: "stored",
        rows: rowsOf(preparedRow(0), settledRow(0), preparedRow(1)),
      } satisfies WriteObservation;
    case "later prepared with broken prior link":
    case "later prepared with broken prior dependency":
      return {
        outcome: refusals.invalidDetail(
          scenario === "later prepared with broken prior link"
            ? "prepared_decision_mismatch"
            : "artifact_dependency",
        ),
        rows: rowsOf(preparedRow(0), settledRow(0)),
      } satisfies WriteObservation;
    case "settlement stores":
      return {
        outcome: "stored",
        rows: rowsOf(preparedRow(0, 0), settledRow(0)),
      } satisfies WriteObservation;
    case "settlement with corrupt prepared row":
      return {
        outcome: refusals.invalidDetail("prepared_decision_missing"),
        rows: [{ logicalKey: "decision/0/prepared", kind: "brief", reserved: 0 }],
      };
    case "settlement with decision mismatch":
    case "settlement with hash mismatch":
      return {
        outcome: refusals.invalidDetail("prepared_decision_mismatch"),
        rows: [preparedRow(0)],
      } satisfies WriteObservation;
    case "settlement with zero reserve":
      return {
        outcome: refusals.invalidDetail("prepared_decision_mismatch"),
        rows: [preparedRow(0, 0)],
      } satisfies WriteObservation;
    case "settlement at the reserve boundary":
      return {
        outcome: "stored",
        rows: rowsOf(preparedRow(0, 0), settledRow(0), fillerRow),
      } satisfies WriteObservation;
    case "settlement with broken prepared dependency":
      return {
        outcome: refusals.invalidDetail("artifact_dependency"),
        rows: [preparedRow(0)],
      } satisfies WriteObservation;
    default: {
      const unhandled: never = scenario;
      return unhandled;
    }
  }
}

oracleProperty({
  id: "review-artifact-decision-order",
  owns: ["src/agentWork/reviewArtifactRepository.ts#openReviewArtifactStore"],
  law: {
    statement:
      "For every publication decision, a first prepared decision reserves the 8 KiB settlement room, a later prepared decision requires the previous decision settled with a matching decision id and hash, settlement requires the prepared artifact with the matching decision id, hash and reserve (and that reserve pays for its bytes), and the prepared artifact's own dependency chain must still hold.",
    authority:
      "docs/agent-work-ops.md § Validated review artifact recovery: 8 KiB is reserved for each prepared decision, a settlement row is not proof of acceptance alone, and identical keys are reused.",
    limits:
      "One decision sequence and one predecessor row. The canonical payload and remote receipt fields are inputs here, not judged. The decision key grammar fixes each predecessor's order, so the walk relies on a decoded row's order instead of comparing it.",
  },
  histories: {
    arbitrary: decisionHistories,
    runs: 14,
    bases: 1,
    fixedSeeds: [seed],
    states: decisionStates,
    constructed: decisionScenarios.map((scenario) => ({
      name: scenario,
      enters: [scenario],
      build: (base: DecisionPlan) => ({ ...base, scenario }),
    })),
  },
  model: ({ scenario }) => decisionResult(scenario),
  driver: async (plan, observe) => {
    await inOracleDatabase(async (db) => {
      await installRun(db, healthyFence);
      const store = openReviewArtifactStore(db, binding, 5);
      const prepared = preparedEnvelope(0, plan.tag);
      const preparedHash = reviewArtifactHash(prepared);
      let target: ReviewArtifactEnvelope = preparedEnvelope(0, plan.tag);
      switch (plan.scenario) {
        case "first prepared":
          break;
        case "prepared exact fit":
          await seedFiller(
            db,
            REVIEW_ARTIFACT_BUDGET_BYTES - bytesOf(target) - REVIEW_SETTLEMENT_RESERVE_BYTES,
          );
          break;
        case "prepared budget edge":
          await seedFiller(
            db,
            REVIEW_ARTIFACT_BUDGET_BYTES - bytesOf(target) - REVIEW_SETTLEMENT_RESERVE_BYTES + 1,
          );
          break;
        case "prepared walk over budget": {
          const draft = createReviewArtifactEnvelope(binding, {
            kind: "publication_prepared",
            sequence: 0,
            decisionId: "decision-save",
            operationKey: `operation-${plan.tag}`,
            payload: makeReviewPayload(),
            dependencies: [{ logicalKey: "brief", payloadHash: "c".repeat(64) }],
          });
          const dependency = sizedBrief(
            plan.tag,
            REVIEW_ARTIFACT_BUDGET_BYTES - bytesOf(draft) + 1,
          );
          await seedEnvelope(db, dependency);
          target = createReviewArtifactEnvelope(binding, {
            kind: "publication_prepared",
            sequence: 0,
            decisionId: "decision-save",
            operationKey: `operation-${plan.tag}`,
            payload: makeReviewPayload(),
            dependencies: [{ logicalKey: "brief", payloadHash: reviewArtifactHash(dependency) }],
          });
          break;
        }
        case "later dependency is refused": {
          const later = summaryEnvelope([]);
          await seedEnvelope(db, later);
          target = createReviewArtifactEnvelope(binding, {
            kind: "publication_prepared",
            sequence: 0,
            decisionId: "decision-save",
            operationKey: `operation-${plan.tag}`,
            payload: makeReviewPayload(),
            dependencies: [{ logicalKey: "final-summary", payloadHash: reviewArtifactHash(later) }],
          });
          break;
        }
        case "prepared settlement read over budget":
        case "prepared settlement link over budget": {
          const preparedZero = preparedEnvelope(0, plan.tag);
          const settledZero = settledEnvelope(0, "decision-save", reviewArtifactHash(preparedZero));
          const draft = createReviewArtifactEnvelope(binding, {
            kind: "publication_prepared",
            sequence: 1,
            decisionId: "decision-second",
            operationKey: `operation-${plan.tag}`,
            payload: makeReviewPayload(),
            dependencies: [{ logicalKey: "brief", payloadHash: "c".repeat(64) }],
          });
          const briefBytes =
            REVIEW_ARTIFACT_BUDGET_BYTES -
            bytesOf(draft) -
            1 -
            (plan.scenario === "prepared settlement link over budget" ? bytesOf(settledZero) : 0);
          const dependency = sizedBrief(plan.tag, briefBytes);
          await seedEnvelope(db, preparedZero, { reserved: REVIEW_SETTLEMENT_RESERVE_BYTES });
          await seedRow(db, {
            logicalKey: settledZero.logicalKey,
            order: settledZero.order,
            kind: settledZero.artifact.kind,
            envelope: encodeReviewArtifact(settledZero),
            payloadHash: reviewArtifactHash(settledZero),
            preparedKey: preparedZero.logicalKey,
          });
          await seedEnvelope(db, dependency);
          target = createReviewArtifactEnvelope(binding, {
            kind: "publication_prepared",
            sequence: 1,
            decisionId: "decision-second",
            operationKey: `operation-${plan.tag}`,
            payload: makeReviewPayload(),
            dependencies: [{ logicalKey: "brief", payloadHash: reviewArtifactHash(dependency) }],
          });
          break;
        }
        case "later prepared missing prior":
          target = preparedEnvelope(1, plan.tag);
          break;
        case "later prepared after prior":
          await seedEnvelope(db, prepared, { reserved: REVIEW_SETTLEMENT_RESERVE_BYTES });
          await seedRow(db, {
            logicalKey: `decision/0/settled`,
            order: 101,
            kind: "publication_settled",
            envelope: encodeReviewArtifact(settledEnvelope(0, "decision-save", preparedHash)),
            payloadHash: reviewArtifactHash(settledEnvelope(0, "decision-save", preparedHash)),
            preparedKey: prepared.logicalKey,
          });
          target = preparedEnvelope(1, plan.tag);
          break;
        case "later prepared with broken prior link":
          await seedEnvelope(db, preparedEnvelope(0, plan.tag, "prior-decision"), {
            reserved: REVIEW_SETTLEMENT_RESERVE_BYTES,
          });
          await seedRow(db, {
            logicalKey: `decision/0/settled`,
            order: 101,
            kind: "publication_settled",
            envelope: encodeReviewArtifact(settledEnvelope(0, "other-decision", preparedHash)),
            payloadHash: reviewArtifactHash(settledEnvelope(0, "other-decision", preparedHash)),
            preparedKey: prepared.logicalKey,
          });
          target = preparedEnvelope(1, plan.tag);
          break;
        case "later prepared with broken prior dependency": {
          const broken = createReviewArtifactEnvelope(binding, {
            kind: "publication_prepared",
            sequence: 0,
            decisionId: "decision-save",
            operationKey: `operation-${plan.tag}`,
            payload: makeReviewPayload(),
            dependencies: [{ logicalKey: "brief", payloadHash: "c".repeat(64) }],
          });
          await seedEnvelope(db, broken, { reserved: REVIEW_SETTLEMENT_RESERVE_BYTES });
          await seedRow(db, {
            logicalKey: `decision/0/settled`,
            order: 101,
            kind: "publication_settled",
            envelope: encodeReviewArtifact(
              settledEnvelope(0, "decision-save", reviewArtifactHash(broken)),
            ),
            payloadHash: reviewArtifactHash(
              settledEnvelope(0, "decision-save", reviewArtifactHash(broken)),
            ),
            preparedKey: broken.logicalKey,
          });
          target = preparedEnvelope(1, plan.tag);
          break;
        }
        case "settlement stores":
          await seedEnvelope(db, prepared, { reserved: REVIEW_SETTLEMENT_RESERVE_BYTES });
          target = settledEnvelope(0, "decision-save", preparedHash);
          break;
        case "settlement with corrupt prepared row":
          await seedRow(db, {
            logicalKey: "decision/0/prepared",
            order: 100,
            kind: "brief",
            envelope: encodeReviewArtifact(briefEnvelope(plan.tag)),
            payloadHash: reviewArtifactHash(briefEnvelope(plan.tag)),
          });
          target = settledEnvelope(0, "decision-save", preparedHash);
          break;
        case "settlement with decision mismatch":
          await seedEnvelope(db, prepared, { reserved: REVIEW_SETTLEMENT_RESERVE_BYTES });
          target = settledEnvelope(0, "other-decision", preparedHash);
          break;
        case "settlement with hash mismatch":
          await seedEnvelope(db, prepared, { reserved: REVIEW_SETTLEMENT_RESERVE_BYTES });
          target = settledEnvelope(0, "decision-save", "c".repeat(64));
          break;
        case "settlement with zero reserve":
          await seedEnvelope(db, prepared, { reserved: 0 });
          target = settledEnvelope(0, "decision-save", preparedHash);
          break;
        case "settlement at the reserve boundary":
          await seedEnvelope(db, prepared, { reserved: REVIEW_SETTLEMENT_RESERVE_BYTES });
          target = settledEnvelope(0, "decision-save", preparedHash);
          await seedFiller(db, REVIEW_ARTIFACT_BUDGET_BYTES - bytesOf(target) - bytesOf(prepared));
          break;
        case "settlement with broken prepared dependency": {
          const broken = createReviewArtifactEnvelope(binding, {
            kind: "publication_prepared",
            sequence: 0,
            decisionId: "decision-save",
            operationKey: `operation-${plan.tag}`,
            payload: makeReviewPayload(),
            dependencies: [{ logicalKey: "brief", payloadHash: "c".repeat(64) }],
          });
          await seedEnvelope(db, broken, { reserved: REVIEW_SETTLEMENT_RESERVE_BYTES });
          target = settledEnvelope(0, "decision-save", reviewArtifactHash(broken));
          break;
        }
      }
      observe("write", await observedWrite(db, store, target));
      observe("reach", plan.scenario);
    });
  },
  check: (_plan, trace, expected) =>
    differs(
      "write",
      decisionLaw,
      trace.find((entry) => entry.checkpoint === "write")?.value,
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: "settlement keeps the reserved bytes",
      law: decisionLaw,
      history: { constructed: "settlement stores" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "write"
            ? {
                ...entry,
                value: {
                  outcome: "stored",
                  rows: rowsOf(preparedRow(0), settledRow(0)),
                },
              }
            : entry,
        ),
    },
  ],
});

type ReadScenario =
  | "absent artifact"
  | "matching binding"
  | "other binding fingerprint"
  | "other binding envelope"
  | "corrupt order"
  | "corrupt kind"
  | "corrupt payload hash"
  | "corrupt envelope"
  | "missing dependency"
  | "wrong dependency hash"
  | "over budget walk"
  | "budget exact"
  | "near budget settlement dependency"
  | "settled with unreadable prepared"
  | "settled with prepared mismatch"
  | "settled with broken prepared dependency"
  | "self dependency";
const readScenarios = [
  "absent artifact",
  "matching binding",
  "other binding fingerprint",
  "other binding envelope",
  "corrupt order",
  "corrupt kind",
  "corrupt payload hash",
  "corrupt envelope",
  "missing dependency",
  "wrong dependency hash",
  "over budget walk",
  "budget exact",
  "near budget settlement dependency",
  "settled with unreadable prepared",
  "settled with prepared mismatch",
  "settled with broken prepared dependency",
  "self dependency",
] as const satisfies readonly ReadScenario[];
const readStates = readScenarios;
const readHistories = fc.record({
  scenario: fc.constantFrom(...readScenarios),
  tag: fc.string({ unit: "grapheme-ascii", maxLength: 8 }),
});
type ReadPlan = Generated<typeof readHistories>;
const readLaw = "a stored artifact reads back only under its binding and valid dependencies";

const loadedKind: Partial<Record<ReadScenario, string>> = {
  "matching binding": "final_summary",
  "budget exact": "final_summary",
  "near budget settlement dependency": "publication_prepared",
};

oracleProperty({
  id: "review-artifact-read-binding",
  owns: ["src/agentWork/reviewArtifactRepository.ts#openReviewArtifactStore"],
  law: {
    statement:
      "For every stored artifact row, a read returns the envelope only under the binding that wrote it, and only when every dependency exists, precedes it, matches its hash, the decision predecessor it names still matches, and the walk stays within the store budget — charging each artifact it visits once. A read of an absent row, an unreadable row, or a refused walk is null, never undefined and never an error.",
    authority:
      "docs/agent-work-ops.md § Validated review artifact recovery and docs/features.md Recovery: an older saved artifact is ignored when the schema, installation, pull request, reviewed commits, or settings differ.",
    limits:
      "One root artifact with a short dependency chain. The absence of a row is checked separately from an unreadable row; the envelope schema is an input here.",
  },
  histories: {
    arbitrary: readHistories,
    runs: 10,
    bases: 1,
    fixedSeeds: [seed],
    states: readStates,
    constructed: readScenarios.map((scenario) => ({
      name: scenario,
      enters: [scenario],
      build: (base: ReadPlan) => ({ ...base, scenario }),
    })),
  },
  model: ({ scenario }) => ({ loaded: loadedKind[scenario] ?? null, thrown: null }),
  driver: async (plan, observe) => {
    await inOracleDatabase(async (db) => {
      await installRun(db, healthyFence);
      const store = openReviewArtifactStore(db, binding, 5);
      const dependency = briefEnvelope(plan.tag);
      const dependencyHash =
        plan.scenario === "wrong dependency hash" ? "c".repeat(64) : reviewArtifactHash(dependency);
      const root = summaryEnvelope([{ logicalKey: "brief", payloadHash: dependencyHash }]);
      switch (plan.scenario) {
        case "absent artifact":
          break;
        case "matching binding":
          await seedEnvelope(db, dependency);
          await seedEnvelope(db, root);
          break;
        case "other binding fingerprint":
          await seedEnvelope(db, dependency);
          await seedRow(db, {
            logicalKey: root.logicalKey,
            order: root.order,
            kind: root.artifact.kind,
            envelope: encodeReviewArtifact(root),
            payloadHash: reviewArtifactHash(root),
            inputFingerprint: otherBinding.inputFingerprint,
          });
          break;
        case "other binding envelope": {
          const foreign = createReviewArtifactEnvelope(otherBinding, {
            kind: "final_summary",
            payload: makeReviewPayload(),
            dependencies: [],
          });
          await seedRow(db, {
            logicalKey: foreign.logicalKey,
            order: foreign.order,
            kind: foreign.artifact.kind,
            envelope: encodeReviewArtifact(foreign),
            payloadHash: reviewArtifactHash(foreign),
          });
          break;
        }
        case "corrupt order":
          await seedRow(db, {
            logicalKey: root.logicalKey,
            order: root.order - 1,
            kind: root.artifact.kind,
            envelope: encodeReviewArtifact(root),
            payloadHash: reviewArtifactHash(root),
          });
          break;
        case "corrupt kind":
          await seedRow(db, {
            logicalKey: root.logicalKey,
            order: root.order,
            kind: "brief",
            envelope: encodeReviewArtifact(root),
            payloadHash: reviewArtifactHash(root),
          });
          break;
        case "corrupt payload hash":
          await seedRow(db, {
            logicalKey: root.logicalKey,
            order: root.order,
            kind: root.artifact.kind,
            envelope: encodeReviewArtifact(root),
            payloadHash: "b".repeat(64),
          });
          break;
        case "corrupt envelope":
          await seedRow(db, {
            logicalKey: root.logicalKey,
            order: root.order,
            kind: root.artifact.kind,
            envelope: "{}",
            payloadHash: reviewArtifactHash(root),
          });
          break;
        case "missing dependency":
          await seedEnvelope(db, root);
          break;
        case "wrong dependency hash":
          await seedEnvelope(db, dependency);
          await seedEnvelope(db, root);
          break;
        case "over budget walk":
        case "budget exact": {
          const draft = summaryEnvelope([{ logicalKey: "brief", payloadHash: "c".repeat(64) }]);
          const target =
            plan.scenario === "over budget walk"
              ? REVIEW_ARTIFACT_BUDGET_BYTES - bytesOf(draft) + 1
              : REVIEW_ARTIFACT_BUDGET_BYTES - bytesOf(draft);
          const large = sizedBrief(plan.tag, target);
          await seedEnvelope(db, large);
          await seedEnvelope(
            db,
            summaryEnvelope([{ logicalKey: "brief", payloadHash: reviewArtifactHash(large) }]),
          );
          break;
        }
        case "near budget settlement dependency": {
          const prepared = preparedEnvelope(0, plan.tag);
          const preparedHash = reviewArtifactHash(prepared);
          const settled = settledEnvelope(0, "decision-save", preparedHash);
          const draft = createReviewArtifactEnvelope(binding, {
            kind: "publication_prepared",
            sequence: 1,
            decisionId: "decision-second",
            operationKey: `operation-${plan.tag}`,
            payload: makeReviewPayload(),
            dependencies: [
              { logicalKey: "brief", payloadHash: "c".repeat(64) },
              { logicalKey: "decision/0/settled", payloadHash: "c".repeat(64) },
            ],
          });
          const sized = sizedBrief(
            plan.tag,
            REVIEW_ARTIFACT_BUDGET_BYTES -
              bytesOf(draft) -
              bytesOf(settled) -
              bytesOf(prepared) -
              1,
          );
          await seedEnvelope(db, prepared);
          await seedEnvelope(db, sized);
          await seedRow(db, {
            logicalKey: settled.logicalKey,
            order: settled.order,
            kind: settled.artifact.kind,
            envelope: encodeReviewArtifact(settled),
            payloadHash: reviewArtifactHash(settled),
            preparedKey: prepared.logicalKey,
          });
          await seedEnvelope(
            db,
            createReviewArtifactEnvelope(binding, {
              kind: "publication_prepared",
              sequence: 1,
              decisionId: "decision-second",
              operationKey: `operation-${plan.tag}`,
              payload: makeReviewPayload(),
              dependencies: [
                { logicalKey: "brief", payloadHash: reviewArtifactHash(sized) },
                { logicalKey: "decision/0/settled", payloadHash: reviewArtifactHash(settled) },
              ],
            }),
          );
          break;
        }
        case "settled with unreadable prepared": {
          const corrupt = briefEnvelope(plan.tag);
          await seedRow(db, {
            logicalKey: "decision/0/prepared",
            order: 100,
            kind: "brief",
            envelope: encodeReviewArtifact(corrupt),
            payloadHash: reviewArtifactHash(corrupt),
          });
          const settled = settledEnvelope(0, "decision-save", "c".repeat(64));
          await seedRow(db, {
            logicalKey: settled.logicalKey,
            order: settled.order,
            kind: settled.artifact.kind,
            envelope: encodeReviewArtifact(settled),
            payloadHash: reviewArtifactHash(settled),
            preparedKey: "decision/0/prepared",
          });
          break;
        }
        case "settled with prepared mismatch": {
          const prepared = preparedEnvelope(0, plan.tag, "other-decision");
          await seedEnvelope(db, prepared);
          const settled = settledEnvelope(0, "decision-save", reviewArtifactHash(prepared));
          await seedRow(db, {
            logicalKey: settled.logicalKey,
            order: settled.order,
            kind: settled.artifact.kind,
            envelope: encodeReviewArtifact(settled),
            payloadHash: reviewArtifactHash(settled),
            preparedKey: prepared.logicalKey,
          });
          break;
        }
        case "settled with broken prepared dependency": {
          const prepared = createReviewArtifactEnvelope(binding, {
            kind: "publication_prepared",
            sequence: 0,
            decisionId: "decision-save",
            operationKey: `operation-${plan.tag}`,
            payload: makeReviewPayload(),
            dependencies: [{ logicalKey: "brief", payloadHash: "c".repeat(64) }],
          });
          await seedEnvelope(db, prepared);
          const settled = settledEnvelope(0, "decision-save", reviewArtifactHash(prepared));
          await seedRow(db, {
            logicalKey: settled.logicalKey,
            order: settled.order,
            kind: settled.artifact.kind,
            envelope: encodeReviewArtifact(settled),
            payloadHash: reviewArtifactHash(settled),
            preparedKey: prepared.logicalKey,
          });
          break;
        }
        case "self dependency":
          await seedEnvelope(
            db,
            summaryEnvelope([{ logicalKey: "final-summary", payloadHash: "c".repeat(64) }]),
          );
          break;
      }
      const key =
        plan.scenario === "near budget settlement dependency"
          ? "decision/1/prepared"
          : plan.scenario.startsWith("settled")
            ? "decision/0/settled"
            : "final-summary";
      observe("read", await loadOutcome(store, key));
      observe("reach", plan.scenario);
    });
  },
  check: (_plan, trace, expected) =>
    differs("read", readLaw, trace.find((entry) => entry.checkpoint === "read")?.value, expected) ??
    pass,
  calibrations: [
    {
      name: "a foreign binding reads the stored summary",
      law: readLaw,
      history: { constructed: "other binding envelope" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "read"
            ? { ...entry, value: { loaded: "final_summary", thrown: null } }
            : entry,
        ),
    },
  ],
});
