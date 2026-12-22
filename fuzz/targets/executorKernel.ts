import assert from "node:assert/strict";
import path from "node:path";
import type { Pool, PoolClient } from "pg";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConforms, createSpockTrace } from "tear-spock";
import {
  canonicalInputFingerprint,
  canonicalJsonStringify,
} from "../../src/agentWork/canonicalArtifact.ts";
import { runPhasedExecutor, type KernelArtifactStore } from "../../src/agentWork/executorKernel.ts";
import type {
  VerdictProjectionRow,
  VerdictProjectionStore,
} from "../../src/agentWork/verdictProjectionRepository.ts";
import {
  sha256Hex,
  type WorkOutputArtifactRow,
} from "../../src/agentWork/workOutputArtifactRepository.ts";
import { fenceForEpoch } from "../../src/agentWork/writeFence.ts";
import { AppError, isAppError } from "../../src/errors/appError.ts";
import { isRecord } from "../../src/util/typeGuards.ts";
import type { FuzzTarget } from "../types.ts";

const SPEC_PATH = path.resolve(import.meta.dirname, "../../spec/executor_kernel.spock");

type StepKind =
  | "attempt_succeed"
  | "attempt_transient_fail"
  | "advance_head"
  | "lease_takeover"
  | "stale_worker_attempt"
  | "recover_verdict";

const stepGen = gen.constantFrom<StepKind>(
  "attempt_succeed",
  "attempt_transient_fail",
  "advance_head",
  "lease_takeover",
  "stale_worker_attempt",
  "recover_verdict",
);

function decodePayload(raw: unknown): { readonly body: string } | null {
  if (!isRecord(raw) || typeof raw.body !== "string") return null;
  return { body: raw.body };
}

export const executorKernelTarget: FuzzTarget = {
  name: "executor-kernel",
  spec: "spec/executor_kernel.spock",
  description:
    "Phase-separated executor kernel atomic commit, recovery, and verdict projection outbox",
  async run(options: PropertyOptions) {
    const fakePool = {} as Pool;
    const fakeClient = {} as PoolClient;

    await property(gen.array(stepGen, { minLength: 1, maxLength: 10 }), async (steps) => {
      let currentHead: "H1" | "H2" = "H1";
      let liveEpoch: 1 | 2 = 1;
      const state: {
        artifact: WorkOutputArtifactRow | null;
        verdict: VerdictProjectionRow | null;
      } = { artifact: null, verdict: null };
      let lastArtifactHead: "H1" | "H2" = "H1";
      let lastArtifactEpoch = 0;
      let produceRunsOnCurrentHead = 0;
      let modelAttempts = 0;
      let publicationAttempts = 0;
      let published = false;
      let staleEpochCommitted = false;

      const checkLease = (epoch: number | null) => {
        if (epoch != null && epoch !== liveEpoch) {
          throw new AppError({
            domain: "agent_work",
            kind: "pr_actor_lease_lost",
            message: "stale lease",
          });
        }
      };

      const artifactStore: KernelArtifactStore = {
        async saveWorkOutputArtifact(_client, params) {
          const epoch = params.fence.kind === "lease" ? params.fence.epoch : null;
          checkLease(epoch);
          const envelope = params.preEncodedEnvelope ?? canonicalJsonStringify(params.payload);
          state.artifact = {
            workItemId: params.workItemId,
            artifactKind: params.artifactKind,
            headSha: params.headSha,
            inputFingerprint: params.inputFingerprint,
            payloadHash: sha256Hex(envelope),
            envelope,
            encodedBytes: Buffer.byteLength(envelope, "utf8"),
            leaseEpoch: epoch,
            attemptCount: params.attemptCount,
          };
          lastArtifactHead = params.headSha === "H2" ? "H2" : "H1";
          lastArtifactEpoch = epoch ?? 0;
          publicationAttempts = 0;
          return state.artifact;
        },
        async getWorkOutputArtifact(_client, params) {
          const epoch = params.fence.kind === "lease" ? params.fence.epoch : null;
          checkLease(epoch);
          return state.artifact;
        },
        async deleteWorkOutputArtifact(_client, params) {
          const epoch = params.fence.kind === "lease" ? params.fence.epoch : null;
          checkLease(epoch);
          const existed = state.artifact != null;
          state.artifact = null;
          return existed;
        },
        async incrementWorkOutputArtifactAttempt(_client, params) {
          const epoch = params.fence.kind === "lease" ? params.fence.epoch : null;
          checkLease(epoch);
          if (state.artifact == null) return null;
          const next = state.artifact.attemptCount + 1;
          state.artifact = { ...state.artifact, attemptCount: next };
          publicationAttempts = next;
          return next;
        },
      };

      const verdictStore: VerdictProjectionStore = {
        async upsertVerdictProjection(_client, params) {
          const epoch = params.fence.kind === "lease" ? params.fence.epoch : null;
          checkLease(epoch);
          const canonical = canonicalJsonStringify(params.payload);
          const now = new Date();
          state.verdict = {
            workItemId: params.workItemId,
            projectionKind: params.projectionKind,
            resourceKey: params.resourceKey,
            reviewLens: params.reviewLens,
            headSha: params.headSha,
            verdictStatus: "pending",
            payloadHash: sha256Hex(canonical),
            payload: params.payload,
            leaseEpoch: epoch,
            publicationAttempts: 0,
            lastError: null,
            projectedAt: null,
            createdAt: now,
            updatedAt: now,
          };
          return state.verdict;
        },
        async getVerdictProjection(_client, params) {
          const epoch = params.fence.kind === "lease" ? params.fence.epoch : null;
          checkLease(epoch);
          return state.verdict;
        },
        async recordVerdictProjectionAttempt(_client, params) {
          const epoch = params.fence.kind === "lease" ? params.fence.epoch : null;
          checkLease(epoch);
          if (state.verdict == null) return null;
          state.verdict = {
            ...state.verdict,
            publicationAttempts: state.verdict.publicationAttempts + 1,
            lastError: params.error ?? null,
          };
          return state.verdict;
        },
        async markVerdictProjectionProjected(_client, params) {
          const epoch = params.fence.kind === "lease" ? params.fence.epoch : null;
          checkLease(epoch);
          if (state.verdict == null || state.verdict.verdictStatus !== "pending") return false;
          state.verdict = { ...state.verdict, verdictStatus: "projected", projectedAt: new Date() };
          return true;
        },
        async markVerdictProjectionSuperseded(_client, params) {
          const epoch = params.fence.kind === "lease" ? params.fence.epoch : null;
          checkLease(epoch);
          if (state.verdict == null || state.verdict.verdictStatus !== "pending") return false;
          state.verdict = { ...state.verdict, verdictStatus: "superseded" };
          return true;
        },
        async markVerdictProjectionFailed(_client, params) {
          const epoch = params.fence.kind === "lease" ? params.fence.epoch : null;
          checkLease(epoch);
          if (state.verdict == null || state.verdict.verdictStatus !== "pending") return false;
          state.verdict = { ...state.verdict, verdictStatus: "failed", lastError: params.error };
          return true;
        },
      };

      const verdictStatusToSpock = () => {
        if (state.verdict == null) return "VNone";
        if (state.verdict.verdictStatus === "pending") return "VPending";
        if (state.verdict.verdictStatus === "projected") return "VProjected";
        return "VSuperseded";
      };

      const snapshot = () => ({
        current_head: currentHead,
        live_epoch: liveEpoch,
        artifact_present: state.artifact != null,
        artifact_head: lastArtifactHead,
        artifact_epoch: lastArtifactEpoch,
        verdict_status: verdictStatusToSpock(),
        produce_runs_on_current_head: produceRunsOnCurrentHead,
        model_attempts: modelAttempts,
        publication_attempts: publicationAttempts,
        published,
        stale_epoch_committed: staleEpochCommitted,
        projected_without_commit: false,
      });

      const trace = createSpockTrace().init(snapshot());

      for (const step of steps) {
        if (step === "advance_head") {
          if (published || currentHead === "H2") continue;
          currentHead = "H2";
          produceRunsOnCurrentHead = 0;
          trace.step(snapshot(), "advance_head", []);
          continue;
        }
        if (step === "lease_takeover") {
          if (published || liveEpoch === 2) continue;
          liveEpoch = 2;
          trace.step(snapshot(), "lease_takeover", []);
          continue;
        }
        if (step === "recover_verdict") {
          const currentVerdict = state.verdict;
          if (currentVerdict == null || currentVerdict.verdictStatus !== "pending") continue;
          await verdictStore.markVerdictProjectionProjected(fakePool, {
            workItemId: "wi-1",
            projectionKind: "review_verdict",
            payloadHash: currentVerdict.payloadHash,
            fence: fenceForEpoch(null),
          });
          trace.step(snapshot(), "recover_stranded_verdict", []);
          continue;
        }
        if (step === "stale_worker_attempt") {
          if (published || liveEpoch !== 2) continue;
          const staleEpoch = 1;
          try {
            await runPhasedExecutor({
              pool: fakePool,
              workItemId: "wi-1",
              artifactKind: "review_summary",
              headSha: currentHead,
              inputFingerprint: canonicalInputFingerprint({ headSha: currentHead }),
              fence: fenceForEpoch(staleEpoch),
              artifactStore,
              verdictStore,
              verdictProjectionKind: "review_verdict",
              transact: async (fn) => fn(fakeClient),
              lockLease: async (_c, _id, epoch) => checkLease(epoch),
              decode: decodePayload,
              produce: async () => {
                staleEpochCommitted = true;
                return { kind: "output", output: { body: "stale" } };
              },
              project: async () => "published",
            });
            assert.fail("stale worker should not commit or project");
          } catch (error) {
            assert.equal(
              isAppError(error) && error.code === "agent_work.pr_actor_lease_lost",
              true,
            );
          }
          continue;
        }

        if (published || publicationAttempts >= 4) continue;
        const hadValidArtifact = state.artifact != null && state.artifact.headSha === currentHead;
        if (!hadValidArtifact && modelAttempts >= 2) continue;

        const failPublish = step === "attempt_transient_fail";
        const workerEpoch = liveEpoch;
        let producedThisCall = false;

        try {
          await runPhasedExecutor({
            pool: fakePool,
            workItemId: "wi-1",
            artifactKind: "review_summary",
            headSha: currentHead,
            inputFingerprint: canonicalInputFingerprint({ headSha: currentHead }),
            fence: fenceForEpoch(workerEpoch),
            artifactStore,
            verdictStore,
            verdictProjectionKind: "review_verdict",
            transact: async (fn) => fn(fakeClient),
            lockLease: async (_c, _id, epoch) => checkLease(epoch),
            decode: decodePayload,
            produce: async () => {
              producedThisCall = true;
              produceRunsOnCurrentHead += 1;
              modelAttempts += 1;
              return {
                kind: "output",
                output: { body: `summary-${currentHead}` },
                verdictProjection: {
                  projectionKind: "review_verdict",
                  resourceKey: "owner/repo#1",
                  reviewLens: "review",
                  headSha: currentHead,
                  payload: { headSha: currentHead, outcome: { kind: "published" } },
                },
              };
            },
            project: async () => {
              if (producedThisCall) {
                trace.step(
                  {
                    ...snapshot(),
                    publication_attempts: Math.max(0, publicationAttempts - 1),
                  },
                  "produce_and_commit",
                  [workerEpoch],
                );
              }
              if (failPublish) {
                throw new Error("transient GitHub 502");
              }
              published = true;
              return "published";
            },
            projectVerdict: async (row) => {
              await verdictStore.markVerdictProjectionProjected(fakePool, {
                workItemId: row.workItemId,
                projectionKind: row.projectionKind,
                payloadHash: row.payloadHash,
                fence: fenceForEpoch(workerEpoch),
              });
            },
          });
          trace.step(snapshot(), "project_and_cleanup", [workerEpoch]);
        } catch (error) {
          assert.equal(failPublish, true, `unexpected failure: ${String(error)}`);
          trace.step(snapshot(), "project_transient_fail", [workerEpoch]);
        }
      }

      assert.equal(staleEpochCommitted, false);
      assert.ok(produceRunsOnCurrentHead <= 1);
      await assertConforms(trace, { spec: SPEC_PATH, model: "safe" });
    }).check(options);
  },
};
