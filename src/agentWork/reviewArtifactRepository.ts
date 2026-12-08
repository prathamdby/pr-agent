import type { Pool, PoolClient } from "pg";
import { inTransaction, queryOne } from "../db/postgres.ts";
import { AppError } from "../errors/appError.ts";
import {
  encodeReviewArtifact,
  parseReviewArtifactEnvelope,
  reviewArtifactDependencies,
  reviewArtifactHash,
  reviewArtifactInvalid,
  type ReviewArtifactBinding,
  type ReviewArtifactEnvelope,
} from "../review/recovery/reviewArtifacts.ts";
import { lockPrActorLeaseForUpdate } from "./prActorLease.ts";

export const REVIEW_ARTIFACT_BUDGET_BYTES = 1_048_576;
export const REVIEW_SETTLEMENT_RESERVE_BYTES = 8_192;

export type ReviewArtifactWriteResult = "stored" | "existing" | "capacity" | "incompatible";

export type ReviewArtifactRefusal =
  | "artifact_dependency"
  | "decision_order"
  | "prepared_decision_missing"
  | "prepared_decision_mismatch"
  | "artifact_budget";

type SettledArtifact = Extract<ReviewArtifactEnvelope["artifact"], { kind: "publication_settled" }>;

type ArtifactRow = {
  logical_key: string;
  artifact_order: number;
  kind: ReviewArtifactEnvelope["artifact"]["kind"];
  input_fingerprint: string;
  payload_hash: string;
  envelope: string;
  encoded_bytes: number;
  reserved_bytes: number;
};

function decodeArtifact(row: ArtifactRow, binding: ReviewArtifactBinding) {
  const envelope = parseReviewArtifactEnvelope(JSON.parse(row.envelope));
  if (
    envelope === null ||
    row.logical_key !== envelope.logicalKey ||
    row.artifact_order !== envelope.order ||
    row.kind !== envelope.artifact.kind ||
    row.input_fingerprint !== binding.inputFingerprint ||
    encodeReviewArtifact(envelope.binding) !== encodeReviewArtifact(binding) ||
    row.payload_hash !== reviewArtifactHash(envelope)
  )
    return null;
  return envelope;
}

async function artifactRow(db: Pool | PoolClient, workItemId: string, logicalKey: string) {
  return queryOne<ArtifactRow>(
    db,
    `SELECT logical_key, artifact_order, kind, input_fingerprint, payload_hash, envelope,
            encoded_bytes, reserved_bytes
       FROM review_run_artifacts WHERE work_item_id = $1 AND logical_key = $2`,
    [workItemId, logicalKey],
  );
}

async function artifactBytesInUse(db: Pool | PoolClient, workItemId: string) {
  const result = await db.query<{ bytes: number }>(
    `SELECT COALESCE(SUM(encoded_bytes + reserved_bytes), 0)::int AS bytes
       FROM review_run_artifacts WHERE work_item_id = $1`,
    [workItemId],
  );
  return result.rows[0].bytes;
}

async function lockRunningReview(
  client: PoolClient,
  binding: ReviewArtifactBinding,
  leaseEpoch: number | null,
) {
  if (leaseEpoch === null || !Number.isSafeInteger(leaseEpoch) || leaseEpoch <= 0) {
    throw new AppError({
      domain: "agent_work",
      kind: "pr_actor_lease_lost",
      message: "Review artifact writes require a numeric execution epoch",
      context: { workItemId: binding.workItemId },
    });
  }
  await lockPrActorLeaseForUpdate(client, binding.workItemId, leaseEpoch);
  const item = await queryOne<{
    type: string;
    status: string;
    cancel_requested_at: Date | null;
    execution_epoch: string | null;
    resource_key: string;
    owner: string;
    repo: string;
    pr_number: number;
    installation_id: string;
    head_sha: string;
    review_lens: string | null;
  }>(
    client,
    `SELECT type, status, cancel_requested_at, execution_epoch, resource_key,
            owner, repo, pr_number, installation_id, head_sha, review_lens
       FROM agent_work_items WHERE id = $1 FOR UPDATE`,
    [binding.workItemId],
  );
  if (!item || item.status !== "running" || item.cancel_requested_at !== null) {
    throw new AppError({
      domain: "agent_work",
      kind: "execution_aborted",
      message: "Review artifact write stopped because the work is no longer active",
      context: { workItemId: binding.workItemId },
    });
  }
  if (Number(item.execution_epoch) !== leaseEpoch) {
    throw new AppError({
      domain: "agent_work",
      kind: "pr_actor_lease_lost",
      message: "Review artifact execution epoch no longer matches",
      context: { workItemId: binding.workItemId, leaseEpoch },
    });
  }
  if (
    item.type !== "review" ||
    item.review_lens !== "review" ||
    item.resource_key !== binding.resourceKey ||
    item.owner !== binding.owner ||
    item.repo !== binding.repo ||
    item.pr_number !== binding.prNumber ||
    Number(item.installation_id) !== binding.installationId ||
    item.head_sha !== binding.headSha
  )
    reviewArtifactInvalid("artifact_identity");
}

function asPrepared(envelope: ReviewArtifactEnvelope) {
  return envelope.artifact as Extract<
    ReviewArtifactEnvelope["artifact"],
    { kind: "publication_prepared" }
  >;
}

async function dependencyMismatch(db: Pool | PoolClient, envelope: ReviewArtifactEnvelope) {
  const binding = envelope.binding;
  const loaded = new Map<string, ReviewArtifactEnvelope>([[envelope.logicalKey, envelope]]);
  const pending: ReviewArtifactEnvelope[] = [envelope];
  let bytes = Buffer.byteLength(encodeReviewArtifact(envelope), "utf8");
  let overBudget = false;

  async function read(logicalKey: string) {
    const cached = loaded.get(logicalKey);
    if (cached !== undefined) return cached;
    const row = await artifactRow(db, binding.workItemId, logicalKey);
    if (row === null) return null;
    bytes += row.encoded_bytes;
    if (bytes > REVIEW_ARTIFACT_BUDGET_BYTES) {
      overBudget = true;
      return null;
    }
    const prior = decodeArtifact(row, binding);
    if (prior !== null) {
      loaded.set(logicalKey, prior);
      pending.push(prior);
      return prior;
    }
    return null;
  }

  async function settledLink(settled: SettledArtifact) {
    const prior = await read(`decision/${settled.sequence}/prepared`);
    if (prior === null) {
      if (overBudget) return "artifact_budget" as const;
      return "prepared_decision_missing" as const;
    }
    const prepared = asPrepared(prior);
    if (
      prepared.decisionId !== settled.decisionId ||
      reviewArtifactHash(prior) !== settled.preparedHash
    )
      return "prepared_decision_mismatch" as const;
    return null;
  }

  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    const seen = new Set<string>();
    for (const dependency of reviewArtifactDependencies(current)) {
      if (seen.has(dependency.logicalKey)) return "artifact_dependency";
      seen.add(dependency.logicalKey);
      const prior = await read(dependency.logicalKey);
      if (prior === null) {
        if (overBudget) return "artifact_budget";
        return "artifact_dependency";
      }
      if (prior.order >= current.order || reviewArtifactHash(prior) !== dependency.payloadHash)
        return "artifact_dependency";
    }
    const artifact = current.artifact;
    if (artifact.kind === "publication_settled") {
      const refusal = await settledLink(artifact);
      if (refusal !== null) return refusal;
    } else if (artifact.kind === "publication_prepared" && artifact.sequence > 0) {
      const prior = await read(`decision/${artifact.sequence - 1}/settled`);
      if (prior === null) {
        if (overBudget) return "artifact_budget";
        return "decision_order";
      }
    }
  }
  return null;
}

export type ReviewArtifactStore = {
  load: (logicalKey: string) => Promise<ReviewArtifactEnvelope | null>;
  save: (envelope: unknown) => Promise<ReviewArtifactWriteResult>;
};

export function openReviewArtifactStore(
  pool: Pool,
  binding: ReviewArtifactBinding,
  leaseEpoch: number | null,
) {
  const identity: ReviewArtifactBinding = { ...binding };
  const store: ReviewArtifactStore = {
    async load(logicalKey) {
      const row = await artifactRow(pool, identity.workItemId, logicalKey);
      if (row === null) return null;
      const envelope = decodeArtifact(row, identity);
      if (envelope === null) return null;
      return (await dependencyMismatch(pool, envelope)) === null ? envelope : null;
    },
    async save(value) {
      const envelope = parseReviewArtifactEnvelope(value);
      if (envelope === null) reviewArtifactInvalid("artifact_schema");
      if (encodeReviewArtifact(envelope.binding) !== encodeReviewArtifact(identity)) {
        reviewArtifactInvalid("artifact_identity");
      }
      const encoded = encodeReviewArtifact(envelope);
      const encodedBytes = Buffer.byteLength(encoded, "utf8");
      const hash = reviewArtifactHash(envelope);
      return inTransaction(pool, async (client) => {
        await lockRunningReview(client, identity, leaseEpoch);
        const existing = await artifactRow(client, identity.workItemId, envelope.logicalKey);
        if (existing !== null) {
          if (decodeArtifact(existing, identity) === null) return "incompatible";
          if (existing.envelope !== encoded) reviewArtifactInvalid("artifact_conflict");
          if ((await dependencyMismatch(client, envelope)) !== null) return "incompatible";
          return "existing";
        }
        const refusal = await dependencyMismatch(client, envelope);
        if (refusal === "artifact_budget") return "capacity";
        if (refusal !== null) reviewArtifactInvalid(refusal);
        const settlement =
          envelope.artifact.kind === "publication_settled" ? envelope.artifact : null;
        let reserve = 0;
        let releasedReserve = 0;
        if (envelope.artifact.kind === "publication_prepared")
          reserve = REVIEW_SETTLEMENT_RESERVE_BYTES;
        if (settlement !== null) {
          const prepared = await queryOne<{ reserved_bytes: number }>(
            client,
            `SELECT reserved_bytes FROM review_run_artifacts
              WHERE work_item_id = $1 AND logical_key = $2 AND reserved_bytes = $3`,
            [
              identity.workItemId,
              `decision/${settlement.sequence}/prepared`,
              REVIEW_SETTLEMENT_RESERVE_BYTES,
            ],
          );
          if (prepared === null) reviewArtifactInvalid("prepared_decision_mismatch");
          releasedReserve = REVIEW_SETTLEMENT_RESERVE_BYTES;
        }
        if (
          (await artifactBytesInUse(client, identity.workItemId)) +
            encodedBytes +
            reserve -
            releasedReserve >
          REVIEW_ARTIFACT_BUDGET_BYTES
        )
          return "capacity";
        await client.query(
          `INSERT INTO review_run_artifacts
             (work_item_id, logical_key, artifact_order, kind, input_fingerprint, payload_hash,
              envelope, reserved_bytes, prepared_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            identity.workItemId,
            envelope.logicalKey,
            envelope.order,
            envelope.artifact.kind,
            identity.inputFingerprint,
            hash,
            encoded,
            reserve,
            settlement === null ? null : `decision/${settlement.sequence}/prepared`,
          ],
        );
        if (settlement !== null)
          await client.query(
            `UPDATE review_run_artifacts SET reserved_bytes = 0
              WHERE work_item_id = $1 AND logical_key = $2`,
            [identity.workItemId, `decision/${settlement.sequence}/prepared`],
          );
        return "stored";
      });
    },
  };
  return store;
}
