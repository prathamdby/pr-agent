import { errorMessage } from "../errors/appError.ts";
import { logWarn } from "../evlog.ts";
import { isRecord } from "../util/typeGuards.ts";
import {
  redactWorkOutputArtifactPayload,
  sha256Hex,
  WORK_OUTPUT_ARTIFACT_MAX_BYTES,
  type WorkOutputArtifactRow,
} from "./workOutputArtifactRepository.ts";

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).toSorted()) {
      const entry = value[key];
      if (entry === undefined) continue;
      out[key] = canonicalizeJsonValue(entry);
    }
    return out;
  }
  return value;
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value));
}

export function canonicalInputFingerprint(parts: Record<string, unknown>): string {
  return sha256Hex(canonicalJsonStringify(parts));
}

export type EncodeCanonicalArtifactResult<TOutput extends Record<string, unknown>> =
  | {
      readonly ok: true;
      readonly envelope: string;
      readonly payloadHash: string;
      readonly encodedBytes: number;
      readonly payload: TOutput;
    }
  | {
      readonly ok: false;
      readonly reason: "oversized";
      readonly encodedBytes: number;
      readonly maxBytes: number;
      readonly payload: TOutput;
    };

export function encodeCanonicalArtifact<TOutput extends Record<string, unknown>>(params: {
  readonly payload: TOutput;
  readonly redact?: boolean | ((payload: TOutput) => TOutput);
  readonly maxBytes?: number;
}): EncodeCanonicalArtifactResult<TOutput> {
  const maxBytes = params.maxBytes ?? WORK_OUTPUT_ARTIFACT_MAX_BYTES;
  const normalizedPayload =
    typeof params.redact === "function"
      ? params.redact(params.payload)
      : params.redact === false
        ? params.payload
        : redactWorkOutputArtifactPayload(params.payload);
  const envelope = canonicalJsonStringify(normalizedPayload);
  const encodedBytes = Buffer.byteLength(envelope, "utf8");
  if (encodedBytes > maxBytes) {
    return {
      ok: false,
      reason: "oversized",
      encodedBytes,
      maxBytes,
      payload: normalizedPayload,
    };
  }
  return {
    ok: true,
    envelope,
    payloadHash: sha256Hex(envelope),
    encodedBytes,
    payload: normalizedPayload,
  };
}

export type DecodeCanonicalArtifactFailureReason =
  | "stale_head"
  | "fingerprint_mismatch"
  | "hash_mismatch"
  | "parse_failed"
  | "decode_failed";

export type DecodeCanonicalArtifactResult<TOutput extends Record<string, unknown>> =
  | {
      readonly ok: true;
      readonly output: TOutput;
      readonly row: WorkOutputArtifactRow;
      readonly legacyFingerprintMatched: boolean;
    }
  | { readonly ok: false; readonly reason: DecodeCanonicalArtifactFailureReason };

export function decodeCanonicalArtifact<TOutput extends Record<string, unknown>>(params: {
  readonly row: WorkOutputArtifactRow;
  readonly expectedHeadSha: string;
  readonly expectedInputFingerprint: string;
  readonly compatibleInputFingerprints?: readonly string[];
  readonly decode: (raw: unknown) => TOutput | null;
}): DecodeCanonicalArtifactResult<TOutput> {
  const { row, expectedHeadSha, expectedInputFingerprint, compatibleInputFingerprints, decode } =
    params;
  if (row.headSha !== expectedHeadSha) {
    return { ok: false, reason: "stale_head" };
  }
  const exactFingerprintMatch = row.inputFingerprint === expectedInputFingerprint;
  const legacyFingerprintMatched =
    !exactFingerprintMatch &&
    (compatibleInputFingerprints?.includes(row.inputFingerprint) ?? false);
  if (!exactFingerprintMatch && !legacyFingerprintMatched) {
    return { ok: false, reason: "fingerprint_mismatch" };
  }
  if (sha256Hex(row.envelope) !== row.payloadHash) {
    logWarn("work_output_artifact_hash_mismatch", {
      workItemId: row.workItemId,
      artifactKind: row.artifactKind,
    });
    return { ok: false, reason: "hash_mismatch" };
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
    return { ok: false, reason: "parse_failed" };
  }
  try {
    const decoded = decode(parsed);
    if (decoded == null) return { ok: false, reason: "decode_failed" };
    return { ok: true, output: decoded, row, legacyFingerprintMatched };
  } catch (error) {
    logWarn("work_output_artifact_decode_failed", {
      workItemId: row.workItemId,
      artifactKind: row.artifactKind,
      message: errorMessage(error),
    });
    return { ok: false, reason: "decode_failed" };
  }
}
