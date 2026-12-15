import type { Pool, PoolClient } from "pg";
import { errorMessage } from "../errors/appError.ts";
import { logInfo, logWarn } from "../evlog.ts";
import * as postgresArtifactRepo from "./workOutputArtifactRepository.ts";
import {
  redactWorkOutputArtifactPayload,
  sha256Hex,
  type WorkOutputArtifactKind,
  type WorkOutputArtifactRow,
} from "./workOutputArtifactRepository.ts";
import type { WriteFence } from "./writeFence.ts";

export {
  workOutputInputFingerprint,
  type WorkOutputArtifactKind,
  type WorkOutputArtifactRow,
} from "./workOutputArtifactRepository.ts";

export type WorkOutputArtifactStore = Pick<
  typeof postgresArtifactRepo,
  "saveWorkOutputArtifact" | "getWorkOutputArtifact" | "deleteWorkOutputArtifact"
>;

export const postgresWorkOutputArtifactStore: WorkOutputArtifactStore = postgresArtifactRepo;

export type SaveThenPublishProduceResult<TOutput extends Record<string, unknown>, TResult> =
  | { readonly kind: "output"; readonly output: TOutput }
  | { readonly kind: "short_circuit"; readonly result: TResult };

export type SaveThenPublishParams<TOutput extends Record<string, unknown>, TResult> = {
  readonly store?: WorkOutputArtifactStore;
  readonly client: Pool | PoolClient;
  readonly workItemId: string;
  readonly artifactKind: WorkOutputArtifactKind;
  readonly headSha: string;
  readonly inputFingerprint: string;
  readonly fence: WriteFence;
  readonly attemptCount: number;
  readonly decode: (raw: unknown) => TOutput | null;
  readonly checkFreshness?: () => Promise<
    { readonly ok: true } | { readonly ok: false; readonly result: TResult }
  >;
  readonly produce: () => Promise<SaveThenPublishProduceResult<TOutput, TResult>>;
  readonly publish: (output: TOutput, meta: { readonly fromArtifact: boolean }) => Promise<TResult>;
  readonly cleanupOnPublish?: (result: TResult) => boolean;
};

function decodeValidatedArtifact<TOutput extends Record<string, unknown>>(params: {
  readonly row: WorkOutputArtifactRow;
  readonly headSha: string;
  readonly inputFingerprint: string;
  readonly decode: (raw: unknown) => TOutput | null;
}): TOutput | null {
  const { row, headSha, inputFingerprint, decode } = params;
  if (row.headSha !== headSha || row.inputFingerprint !== inputFingerprint) {
    return null;
  }
  if (sha256Hex(row.envelope) !== row.payloadHash) {
    logWarn("work_output_artifact_hash_mismatch", {
      workItemId: row.workItemId,
      artifactKind: row.artifactKind,
    });
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.envelope);
  } catch (error) {
    logWarn("work_output_artifact_parse_failed", {
      workItemId: row.workItemId,
      artifactKind: row.artifactKind,
      message: errorMessage(error),
    });
    return null;
  }
  try {
    return decode(parsed);
  } catch (error) {
    logWarn("work_output_artifact_decode_failed", {
      workItemId: row.workItemId,
      artifactKind: row.artifactKind,
      message: errorMessage(error),
    });
    return null;
  }
}

export async function loadValidatedWorkOutputArtifact<
  TOutput extends Record<string, unknown>,
>(params: {
  readonly store?: WorkOutputArtifactStore;
  readonly client: Pool | PoolClient;
  readonly workItemId: string;
  readonly artifactKind: WorkOutputArtifactKind;
  readonly headSha: string;
  readonly inputFingerprint: string;
  readonly fence: WriteFence;
  readonly decode: (raw: unknown) => TOutput | null;
}): Promise<TOutput | null> {
  const store = params.store ?? postgresWorkOutputArtifactStore;
  const row = await store.getWorkOutputArtifact(params.client, {
    workItemId: params.workItemId,
    artifactKind: params.artifactKind,
    fence: params.fence,
  });
  if (row == null) return null;
  return decodeValidatedArtifact({
    row,
    headSha: params.headSha,
    inputFingerprint: params.inputFingerprint,
    decode: params.decode,
  });
}

export async function cleanupWorkOutputArtifactBestEffort(params: {
  readonly store?: WorkOutputArtifactStore;
  readonly client: Pool | PoolClient;
  readonly workItemId: string;
  readonly artifactKind: WorkOutputArtifactKind;
  readonly fence: WriteFence;
}): Promise<void> {
  const store = params.store ?? postgresWorkOutputArtifactStore;
  try {
    await store.deleteWorkOutputArtifact(params.client, {
      workItemId: params.workItemId,
      artifactKind: params.artifactKind,
      fence: params.fence,
    });
  } catch (error) {
    logWarn("work_output_artifact_cleanup_failed", {
      workItemId: params.workItemId,
      artifactKind: params.artifactKind,
      message: errorMessage(error),
    });
  }
}

export async function runSaveThenPublish<TOutput extends Record<string, unknown>, TResult>(
  params: SaveThenPublishParams<TOutput, TResult>,
): Promise<TResult> {
  const store = params.store ?? postgresWorkOutputArtifactStore;
  const shouldCleanup = params.cleanupOnPublish ?? (() => true);

  const saved = await loadValidatedWorkOutputArtifact({
    store,
    client: params.client,
    workItemId: params.workItemId,
    artifactKind: params.artifactKind,
    headSha: params.headSha,
    inputFingerprint: params.inputFingerprint,
    fence: params.fence,
    decode: params.decode,
  });
  if (saved != null) {
    const replayFreshness = await params.checkFreshness?.();
    if (replayFreshness && !replayFreshness.ok) {
      return replayFreshness.result;
    }
    logInfo("work_output_artifact_reused", {
      workItemId: params.workItemId,
      artifactKind: params.artifactKind,
      headSha: params.headSha,
      attemptCount: params.attemptCount,
    });
    const result = await params.publish(saved, { fromArtifact: true });
    if (shouldCleanup(result)) {
      await cleanupWorkOutputArtifactBestEffort({
        store,
        client: params.client,
        workItemId: params.workItemId,
        artifactKind: params.artifactKind,
        fence: params.fence,
      });
    }
    return result;
  }

  const produced = await params.produce();
  if (produced.kind === "short_circuit") {
    return produced.result;
  }

  const redactedOutput = redactWorkOutputArtifactPayload(produced.output);
  const savedRow = await store.saveWorkOutputArtifact(params.client, {
    workItemId: params.workItemId,
    artifactKind: params.artifactKind,
    headSha: params.headSha,
    inputFingerprint: params.inputFingerprint,
    payload: redactedOutput,
    fence: params.fence,
    attemptCount: params.attemptCount,
  });

  const postSaveFreshness = await params.checkFreshness?.();
  if (postSaveFreshness && !postSaveFreshness.ok) {
    return postSaveFreshness.result;
  }

  let outputToPublish: TOutput = redactedOutput;
  if (savedRow != null) {
    const decoded = params.decode(JSON.parse(savedRow.envelope) as unknown);
    if (decoded != null) outputToPublish = decoded;
  } else {
    const decoded = params.decode(redactedOutput);
    if (decoded != null) outputToPublish = decoded;
  }

  const result = await params.publish(outputToPublish, { fromArtifact: false });
  if (shouldCleanup(result)) {
    await cleanupWorkOutputArtifactBestEffort({
      store,
      client: params.client,
      workItemId: params.workItemId,
      artifactKind: params.artifactKind,
      fence: params.fence,
    });
  }
  return result;
}
