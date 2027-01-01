import type { Pool, PoolClient } from "pg";
import { inTransaction } from "../db/postgres.ts";
import { AppError, errorMessage } from "../errors/appError.ts";
import { logInfo, logWarn } from "../evlog.ts";
import { decodeCanonicalArtifact, encodeCanonicalArtifact } from "./canonicalArtifact.ts";
import { lockPrActorLeaseForUpdate } from "./prActorLease.ts";
import {
  cleanupWorkOutputArtifactBestEffort,
  type WorkOutputArtifactStore,
} from "./saveThenPublish.ts";
import {
  postgresVerdictProjectionStore,
  type VerdictProjectionKind,
  type VerdictProjectionRow,
  type VerdictProjectionStore,
} from "./verdictProjectionRepository.ts";
import * as postgresArtifactRepo from "./workOutputArtifactRepository.ts";
import {
  type WorkOutputArtifactKind,
  type WorkOutputArtifactRow,
} from "./workOutputArtifactRepository.ts";
import type { WriteFence } from "./writeFence.ts";

export type KernelArtifactStore = WorkOutputArtifactStore & {
  readonly incrementWorkOutputArtifactAttempt: typeof postgresArtifactRepo.incrementWorkOutputArtifactAttempt;
};

export const postgresKernelArtifactStore: KernelArtifactStore = postgresArtifactRepo;

export type VerdictProjectionCommitInput = {
  readonly projectionKind: VerdictProjectionKind;
  readonly resourceKey: string;
  readonly reviewLens: string;
  readonly headSha: string;
  readonly payload: Record<string, unknown>;
};

export type PhasedProduceResult<TOutput extends Record<string, unknown>, TResult> =
  | { readonly kind: "short_circuit"; readonly result: TResult }
  | {
      readonly kind: "output";
      readonly output: TOutput;
      readonly verdictProjection?: VerdictProjectionCommitInput;
      readonly commitExtra?: (client: PoolClient) => Promise<void>;
    };

export type PhasedProjectMeta = {
  readonly fromArtifact: boolean;
  readonly publicationAttempt: number;
  readonly verdictProjection: VerdictProjectionRow | null;
};

export type PhasedExecutorParams<TOutput extends Record<string, unknown>, TResult> = {
  readonly pool: Pool;
  readonly workItemId: string;
  readonly artifactKind: WorkOutputArtifactKind;
  readonly headSha: string;
  readonly inputFingerprint: string;
  readonly compatibleInputFingerprints?: readonly string[];
  readonly fence: WriteFence;
  readonly maxPublicationAttempts?: number;
  readonly artifactStore?: KernelArtifactStore;
  readonly verdictStore?: VerdictProjectionStore;
  readonly verdictProjectionKind?: VerdictProjectionKind;
  readonly redact?: boolean | ((payload: TOutput) => TOutput);
  readonly oversizedPolicy?: "bypass" | "throw";
  readonly transact?: <R>(fn: (client: PoolClient) => Promise<R>) => Promise<R>;
  readonly lockLease?: (
    client: PoolClient,
    workItemId: string,
    leaseEpoch: number,
  ) => Promise<void>;
  readonly lockCommit?: (client: PoolClient) => Promise<void>;
  readonly decode: (raw: unknown) => TOutput | null;
  readonly checkFreshness?: () => Promise<
    { readonly ok: true } | { readonly ok: false; readonly result: TResult }
  >;
  readonly produce: () => Promise<PhasedProduceResult<TOutput, TResult>>;
  readonly project: (output: TOutput, meta: PhasedProjectMeta) => Promise<TResult>;
  readonly projectVerdict?: (row: VerdictProjectionRow) => Promise<void>;
  readonly cleanupOnProject?: (result: TResult) => boolean;
};

function ensurePublicationBudget(params: {
  readonly workItemId: string;
  readonly artifactKind: WorkOutputArtifactKind;
  readonly publicationAttempt: number;
  readonly maxPublicationAttempts?: number;
}) {
  if (
    params.maxPublicationAttempts != null &&
    params.publicationAttempt > params.maxPublicationAttempts
  ) {
    throw new AppError({
      domain: "agent_work",
      kind: "publication_attempts_exhausted",
      message: `Publication attempts (${params.publicationAttempt}) exhausted budget (${params.maxPublicationAttempts}) for ${params.artifactKind}`,
      context: {
        workItemId: params.workItemId,
        artifactKind: params.artifactKind,
        publicationAttempt: params.publicationAttempt,
        maxPublicationAttempts: params.maxPublicationAttempts,
      },
    });
  }
}

const OVERSIZED_BYPASS_SENTINEL_KEY = "__prAgentOversizedBypass";

function isOversizedBypassEnvelope(envelope: string): boolean {
  try {
    const parsed: unknown = JSON.parse(envelope);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as Record<string, unknown>)[OVERSIZED_BYPASS_SENTINEL_KEY] === true
    );
  } catch {
    return false;
  }
}

export async function runPhasedExecutor<TOutput extends Record<string, unknown>, TResult>(
  params: PhasedExecutorParams<TOutput, TResult>,
): Promise<TResult> {
  const artifactStore = params.artifactStore ?? postgresKernelArtifactStore;
  const verdictStore = params.verdictStore ?? postgresVerdictProjectionStore;
  const transact = params.transact ?? ((fn) => inTransaction(params.pool, fn));
  const lockLease = params.lockLease ?? lockPrActorLeaseForUpdate;
  const shouldCleanup = params.cleanupOnProject ?? (() => true);

  const existingRow = await artifactStore.getWorkOutputArtifact(params.pool, {
    workItemId: params.workItemId,
    artifactKind: params.artifactKind,
    fence: params.fence,
  });

  let priorOversizedAttempts = 0;

  if (existingRow != null) {
    if (
      existingRow.headSha === params.headSha &&
      existingRow.inputFingerprint === params.inputFingerprint &&
      isOversizedBypassEnvelope(existingRow.envelope)
    ) {
      priorOversizedAttempts = existingRow.attemptCount;
      ensurePublicationBudget({
        workItemId: params.workItemId,
        artifactKind: params.artifactKind,
        publicationAttempt: priorOversizedAttempts + 1,
        maxPublicationAttempts: params.maxPublicationAttempts,
      });
    } else {
      const decoded = decodeCanonicalArtifact({
        row: existingRow,
        expectedHeadSha: params.headSha,
        expectedInputFingerprint: params.inputFingerprint,
        compatibleInputFingerprints: params.compatibleInputFingerprints,
        decode: params.decode,
      });
      if (decoded.ok) {
        const replayFreshness = await params.checkFreshness?.();
        if (replayFreshness && !replayFreshness.ok) {
          return replayFreshness.result;
        }

        if (decoded.legacyFingerprintMatched) {
          await transact(async (client) => {
            if (params.fence.kind === "lease") {
              await lockLease(client, params.workItemId, params.fence.epoch);
            }
            if (params.lockCommit) {
              await params.lockCommit(client);
            }
            await artifactStore.saveWorkOutputArtifact(client, {
              workItemId: params.workItemId,
              artifactKind: params.artifactKind,
              headSha: params.headSha,
              inputFingerprint: params.inputFingerprint,
              payload: decoded.output,
              preEncodedEnvelope: existingRow.envelope,
              fence: params.fence,
              attemptCount: 0,
            });
          });
        }

        const incrementedAttempt = await artifactStore.incrementWorkOutputArtifactAttempt(
          params.pool,
          {
            workItemId: params.workItemId,
            artifactKind: params.artifactKind,
            fence: params.fence,
          },
        );
        if (incrementedAttempt == null) {
          throw new AppError({
            domain: "agent_work",
            kind: "pr_actor_lease_lost",
            message: "Artifact attempt increment rejected; lease or artifact is no longer held",
            context: {
              workItemId: params.workItemId,
              artifactKind: params.artifactKind,
              ...(params.fence.kind === "lease" ? { leaseEpoch: params.fence.epoch } : {}),
            },
          });
        }
        const nextPublicationAttempt = incrementedAttempt;

        ensurePublicationBudget({
          workItemId: params.workItemId,
          artifactKind: params.artifactKind,
          publicationAttempt: nextPublicationAttempt,
          maxPublicationAttempts: params.maxPublicationAttempts,
        });

        const pendingVerdict =
          params.verdictProjectionKind != null
            ? await verdictStore.getVerdictProjection(params.pool, {
                workItemId: params.workItemId,
                projectionKind: params.verdictProjectionKind,
                fence: params.fence,
              })
            : null;

        logInfo("executor_kernel_artifact_recovered", {
          workItemId: params.workItemId,
          artifactKind: params.artifactKind,
          headSha: params.headSha,
          publicationAttempt: nextPublicationAttempt,
          hasVerdictProjection: pendingVerdict != null,
        });

        const result = await params.project(decoded.output, {
          fromArtifact: true,
          publicationAttempt: nextPublicationAttempt,
          verdictProjection: pendingVerdict,
        });

        if (
          pendingVerdict != null &&
          pendingVerdict.verdictStatus === "pending" &&
          params.projectVerdict
        ) {
          await params.projectVerdict(pendingVerdict);
        }

        if (shouldCleanup(result)) {
          await cleanupWorkOutputArtifactBestEffort({
            store: artifactStore,
            client: params.pool,
            workItemId: params.workItemId,
            artifactKind: params.artifactKind,
            fence: params.fence,
          });
        }
        return result;
      }

      logInfo("executor_kernel_artifact_invalidated", {
        workItemId: params.workItemId,
        artifactKind: params.artifactKind,
        reason: decoded.reason,
      });
    }
  }

  const produced = await params.produce();
  if (produced.kind === "short_circuit") {
    return produced.result;
  }

  const encoded = encodeCanonicalArtifact({
    payload: produced.output,
    redact: params.redact,
  });

  if (!encoded.ok) {
    logWarn("work_output_artifact_oversized", {
      workItemId: params.workItemId,
      artifactKind: params.artifactKind,
      encodedBytes: encoded.encodedBytes,
      maxBytes: encoded.maxBytes,
    });
    if (params.oversizedPolicy === "throw") {
      throw new AppError({
        domain: "agent_work",
        kind: "artifact_oversized",
        message: `Canonical artifact ${params.artifactKind} exceeded ${encoded.maxBytes} bytes (${encoded.encodedBytes})`,
        context: {
          workItemId: params.workItemId,
          artifactKind: params.artifactKind,
          encodedBytes: encoded.encodedBytes,
          maxBytes: encoded.maxBytes,
        },
      });
    }
  }

  const committed: {
    savedRow: WorkOutputArtifactRow | null;
    verdict: VerdictProjectionRow | null;
  } = { savedRow: null, verdict: null };

  await transact(async (client) => {
    if (params.fence.kind === "lease") {
      await lockLease(client, params.workItemId, params.fence.epoch);
    }
    if (params.lockCommit) {
      await params.lockCommit(client);
    }

    if (encoded.ok) {
      committed.savedRow = await artifactStore.saveWorkOutputArtifact(client, {
        workItemId: params.workItemId,
        artifactKind: params.artifactKind,
        headSha: params.headSha,
        inputFingerprint: params.inputFingerprint,
        payload: encoded.payload,
        preEncodedEnvelope: encoded.envelope,
        fence: params.fence,
        attemptCount: 0,
      });
    } else {
      committed.savedRow = await artifactStore.saveWorkOutputArtifact(client, {
        workItemId: params.workItemId,
        artifactKind: params.artifactKind,
        headSha: params.headSha,
        inputFingerprint: params.inputFingerprint,
        payload: {
          [OVERSIZED_BYPASS_SENTINEL_KEY]: true,
          encodedBytes: encoded.encodedBytes,
          maxBytes: encoded.maxBytes,
        },
        fence: params.fence,
        attemptCount: priorOversizedAttempts,
      });
    }

    if (produced.verdictProjection != null) {
      committed.verdict = await verdictStore.upsertVerdictProjection(client, {
        workItemId: params.workItemId,
        projectionKind: produced.verdictProjection.projectionKind,
        resourceKey: produced.verdictProjection.resourceKey,
        reviewLens: produced.verdictProjection.reviewLens,
        headSha: produced.verdictProjection.headSha,
        payload: produced.verdictProjection.payload,
        fence: params.fence,
      });
    }

    if (produced.commitExtra) {
      await produced.commitExtra(client);
    }
  });

  const postCommitFreshness = await params.checkFreshness?.();
  if (postCommitFreshness && !postCommitFreshness.ok) {
    if (committed.verdict != null) {
      const verdictToSupersede = committed.verdict;
      await verdictStore
        .markVerdictProjectionSuperseded(params.pool, {
          workItemId: verdictToSupersede.workItemId,
          projectionKind: verdictToSupersede.projectionKind,
          fence: params.fence,
        })
        .catch((error: unknown) => {
          logWarn("verdict_projection_supersede_failed", {
            workItemId: params.workItemId,
            message: errorMessage(error),
          });
        });
    }
    return postCommitFreshness.result;
  }

  let outputToProject: TOutput = encoded.payload;
  const committedRow = committed.savedRow;
  if (committedRow != null && encoded.ok) {
    const roundtripped = params.decode(JSON.parse(committedRow.envelope) as unknown);
    if (roundtripped != null) outputToProject = roundtripped;
  } else {
    const roundtripped = params.decode(encoded.payload);
    if (roundtripped != null) outputToProject = roundtripped;
  }

  let publicationAttempt = priorOversizedAttempts + 1;
  if (committedRow != null) {
    const incremented = await artifactStore.incrementWorkOutputArtifactAttempt(params.pool, {
      workItemId: params.workItemId,
      artifactKind: params.artifactKind,
      fence: params.fence,
    });
    if (incremented == null) {
      throw new AppError({
        domain: "agent_work",
        kind: "pr_actor_lease_lost",
        message: "Artifact attempt increment rejected; lease or artifact is no longer held",
        context: {
          workItemId: params.workItemId,
          artifactKind: params.artifactKind,
          ...(params.fence.kind === "lease" ? { leaseEpoch: params.fence.epoch } : {}),
        },
      });
    }
    publicationAttempt = incremented;
  }

  ensurePublicationBudget({
    workItemId: params.workItemId,
    artifactKind: params.artifactKind,
    publicationAttempt,
    maxPublicationAttempts: params.maxPublicationAttempts,
  });

  const result = await params.project(outputToProject, {
    fromArtifact: false,
    publicationAttempt,
    verdictProjection: committed.verdict,
  });

  if (
    committed.verdict != null &&
    params.projectVerdict &&
    committed.verdict.verdictStatus === "pending"
  ) {
    await params.projectVerdict(committed.verdict);
  }

  if (committedRow != null && shouldCleanup(result)) {
    await cleanupWorkOutputArtifactBestEffort({
      store: artifactStore,
      client: params.pool,
      workItemId: params.workItemId,
      artifactKind: params.artifactKind,
      fence: params.fence,
    });
  }

  return result;
}
