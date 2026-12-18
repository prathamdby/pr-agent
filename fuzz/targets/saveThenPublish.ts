import assert from "node:assert/strict";
import path from "node:path";
import type { PoolClient } from "pg";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConforms, createSpockTrace } from "tear-spock";
import {
  runSaveThenPublish,
  workOutputInputFingerprint,
  type WorkOutputArtifactStore,
} from "../../src/agentWork/saveThenPublish.ts";
import {
  sha256Hex,
  type WorkOutputArtifactKind,
  type WorkOutputArtifactRow,
} from "../../src/agentWork/workOutputArtifactRepository.ts";
import { fenceForEpoch } from "../../src/agentWork/writeFence.ts";
import { AppError } from "../../src/errors/appError.ts";
import { isRecord } from "../../src/util/typeGuards.ts";
import type { FuzzTarget } from "../types.ts";

const SPEC_PATH = path.resolve(import.meta.dirname, "../../spec/save_then_publish.spock");

type StepKind =
  | "attempt_succeed"
  | "attempt_transient_fail"
  | "advance_head"
  | "lease_takeover"
  | "stale_worker_attempt"
  | "corrupt_artifact";

const stepGen = gen.constantFrom<StepKind>(
  "attempt_succeed",
  "attempt_transient_fail",
  "advance_head",
  "lease_takeover",
  "stale_worker_attempt",
  "corrupt_artifact",
);

export const saveThenPublishTarget: FuzzTarget = {
  name: "save-then-publish",
  spec: "spec/save_then_publish.spock",
  description: "Durable save-then-publish artifact reuse, head staleness, and lease fencing",
  async run(options: PropertyOptions) {
    const fakeClient = {} as PoolClient;
    await property(gen.array(stepGen, { minLength: 1, maxLength: 12 }), async (steps) => {
      let currentHead: "H1" | "H2" = "H1";
      let liveEpoch: 1 | 2 = 1;
      const box: { stored: WorkOutputArtifactRow | null } = { stored: null };
      let lastArtifactHead: "H1" | "H2" = "H1";
      let lastArtifactEpoch = 0;
      let published = false;
      let staleHeadPublished = false;
      let staleEpochPublished = false;
      let invalidPublished = false;
      let modelRunsSinceInvalidation = 0;

      const store: WorkOutputArtifactStore = {
        async saveWorkOutputArtifact(_client, params) {
          const epoch = params.fence.kind === "lease" ? params.fence.epoch : null;
          if (epoch != null && epoch !== liveEpoch) {
            throw new AppError({
              domain: "agent_work",
              kind: "pr_actor_lease_lost",
              message: "stale lease on save",
            });
          }
          if (
            box.stored != null &&
            box.stored.leaseEpoch != null &&
            epoch != null &&
            box.stored.leaseEpoch > epoch
          ) {
            throw new AppError({
              domain: "agent_work",
              kind: "pr_actor_lease_lost",
              message: "monotonic epoch guard",
            });
          }
          const envelope = JSON.stringify(params.payload);
          box.stored = {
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
          return box.stored;
        },
        async getWorkOutputArtifact(_client, params) {
          const epoch = params.fence.kind === "lease" ? params.fence.epoch : null;
          if (epoch != null && epoch !== liveEpoch) {
            throw new AppError({
              domain: "agent_work",
              kind: "pr_actor_lease_lost",
              message: "stale lease on load",
            });
          }
          return box.stored;
        },
        async deleteWorkOutputArtifact(_client, params) {
          const epoch = params.fence.kind === "lease" ? params.fence.epoch : null;
          if (epoch != null && epoch !== liveEpoch) {
            throw new AppError({
              domain: "agent_work",
              kind: "pr_actor_lease_lost",
              message: "stale lease on delete",
            });
          }
          const existed = box.stored != null;
          box.stored = null;
          return existed;
        },
      };

      const snapshot = () => ({
        current_head: currentHead,
        live_epoch: liveEpoch,
        artifact_present: box.stored != null,
        artifact_head: lastArtifactHead,
        artifact_epoch: lastArtifactEpoch,
        artifact_valid:
          box.stored == null ? true : sha256Hex(box.stored.envelope) === box.stored.payloadHash,
        published,
        stale_head_published: staleHeadPublished,
        stale_epoch_published: staleEpochPublished,
        invalid_published: invalidPublished,
        model_runs_on_current_valid_artifact: modelRunsSinceInvalidation,
      });

      const trace = createSpockTrace().init(snapshot());

      const artifactKind: WorkOutputArtifactKind = "description_payload";
      let attempt = 0;

      for (const step of steps) {
        if (published) break;
        if (step === "advance_head") {
          if (currentHead === "H1") {
            currentHead = "H2";
            modelRunsSinceInvalidation = 0;
            trace.step(snapshot(), "advance_head", []);
          }
          continue;
        }
        if (step === "lease_takeover") {
          if (liveEpoch === 1) {
            liveEpoch = 2;
            trace.step(snapshot(), "lease_takeover", []);
          }
          continue;
        }
        if (step === "corrupt_artifact") {
          if (box.stored != null && sha256Hex(box.stored.envelope) === box.stored.payloadHash) {
            box.stored = { ...box.stored, envelope: '{"head":"tampered"}' };
            modelRunsSinceInvalidation = 0;
            trace.step(snapshot(), "corrupt_artifact", []);
          }
          continue;
        }
        if (step === "stale_worker_attempt") {
          if (liveEpoch === 2) {
            const staleFp = workOutputInputFingerprint({ head: currentHead });
            await assert.rejects(
              () =>
                runSaveThenPublish<{ readonly head: string }, void>({
                  store,
                  client: fakeClient,
                  workItemId: "wi-1",
                  artifactKind,
                  headSha: currentHead,
                  inputFingerprint: staleFp,
                  fence: fenceForEpoch(1),
                  attemptCount: ++attempt,
                  decode: (raw) =>
                    isRecord(raw) && typeof raw.head === "string" ? { head: raw.head } : null,
                  produce: async () => ({ kind: "output", output: { head: currentHead } }),
                  publish: async () => {
                    assert.fail("stale worker must never publish");
                  },
                }),
              (err: unknown) =>
                err instanceof AppError && err.code === "agent_work.pr_actor_lease_lost",
            );
          }
          continue;
        }

        const fp = workOutputInputFingerprint({ head: currentHead });
        const hadValidArtifact: boolean =
          box.stored != null &&
          box.stored.headSha === currentHead &&
          box.stored.inputFingerprint === fp &&
          sha256Hex(box.stored.envelope) === box.stored.payloadHash;
        let ranModel = false;

        try {
          await runSaveThenPublish<{ readonly head: string }, void>({
            store,
            client: fakeClient,
            workItemId: "wi-1",
            artifactKind,
            headSha: currentHead,
            inputFingerprint: fp,
            fence: fenceForEpoch(liveEpoch),
            attemptCount: ++attempt,
            decode: (raw) =>
              isRecord(raw) && typeof raw.head === "string" ? { head: raw.head } : null,
            produce: async () => {
              ranModel = true;
              modelRunsSinceInvalidation += 1;
              return { kind: "output", output: { head: currentHead } };
            },
            publish: async (output) => {
              const stored = box.stored;
              if (
                output.head !== currentHead ||
                (stored != null && stored.headSha !== currentHead)
              ) {
                staleHeadPublished = true;
              }
              if (stored != null && stored.leaseEpoch != null && stored.leaseEpoch > liveEpoch) {
                staleEpochPublished = true;
              }
              if (stored != null && sha256Hex(stored.envelope) !== stored.payloadHash) {
                invalidPublished = true;
              }
              if (ranModel) {
                trace.step(snapshot(), "produce_and_save", [liveEpoch]);
              }
              if (step === "attempt_transient_fail") {
                throw new Error("transient pre-accept failure");
              }
              published = true;
            },
          });
          assert.equal(box.stored, null, "artifact must be cleaned up on publish");
          assert.equal(
            hadValidArtifact && ranModel,
            false,
            "must not rerun model when valid artifact exists",
          );
          trace.step(snapshot(), "publish_and_cleanup", [liveEpoch]);
        } catch (err) {
          if (step === "attempt_transient_fail") {
            assert.equal(
              hadValidArtifact && ranModel,
              false,
              "must not rerun model on valid artifact retry",
            );
            assert.notEqual(box.stored, null, "artifact must remain saved after transient fail");
            trace.step(snapshot(), "publish_transient_fail", [liveEpoch]);
          } else {
            throw err;
          }
        }
      }

      await assertConforms(trace, {
        spec: SPEC_PATH,
        model: "safe",
      });
    }).check(options);
  },
};
