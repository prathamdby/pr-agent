import assert from "node:assert/strict";
import path from "node:path";
import type { PoolClient } from "pg";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConforms, createSpockTrace } from "tear-spock";
import type {
  OperationIntentRow,
  OperationIntentStatus,
} from "../../src/agentWork/operationIntentRepository.ts";
import {
  OPERATION_INTENT_MUTATING_KEY,
  OPERATION_INTENT_RESULT_KEY,
  OPERATION_INTENT_SEND_STARTED_KEY,
  publishOnce,
  type PublishIntentStore,
} from "../../src/agentWork/publishOnce.ts";
import { fenceForEpoch } from "../../src/agentWork/writeFence.ts";
import { AppError } from "../../src/errors/appError.ts";
import type { FuzzTarget } from "../types.ts";

const SPEC_PATH = path.resolve(import.meta.dirname, "../../spec/operation_intent.spock");

type MutateBehavior = "accept" | "known_no_accept" | "unknown_error" | "crash_after_accept";
type RecoverBehavior = "found" | "absent" | "truncated";

type IntentStep = {
  readonly mutateBehavior: MutateBehavior;
  readonly recoverBehavior: RecoverBehavior;
  readonly recordPublish: boolean;
};

const stepGen = gen.record({
  mutateBehavior: gen.constantFrom(
    "accept" as const,
    "known_no_accept" as const,
    "unknown_error" as const,
    "crash_after_accept" as const,
  ),
  recoverBehavior: gen.constantFrom("found" as const, "absent" as const, "truncated" as const),
  recordPublish: gen.bool(),
});

function keyOf(workItemId: string, operationKey: string): string {
  return `${workItemId}\0${operationKey}`;
}

function createInMemoryIntentHarness() {
  const rows = new Map<string, OperationIntentRow>();
  let publishRecordPresent = false;
  let seq = 0;

  const store: PublishIntentStore = {
    async persistOperationIntent(_client, params) {
      const k = keyOf(params.workItemId, params.operationKey);
      const existing = rows.get(k);
      if (existing != null) return { ...existing, detail: { ...existing.detail } };
      seq += 1;
      const created: OperationIntentRow = {
        id: `intent-${seq}`,
        workItemId: params.workItemId,
        operationKey: params.operationKey,
        mutationKind: params.mutationKind,
        status: "pending",
        publishRecordId: null,
        leaseEpoch: params.leaseEpoch ?? null,
        detail: { ...params.detail },
      };
      rows.set(k, created);
      return { ...created, detail: { ...created.detail } };
    },
    async mergeOperationIntentDetail(_client, params) {
      const k = keyOf(params.workItemId, params.operationKey);
      const existing = rows.get(k);
      if (existing == null) return null;
      const updated: OperationIntentRow = {
        ...existing,
        detail: { ...existing.detail, ...params.detail },
      };
      rows.set(k, updated);
      return { ...updated, detail: { ...updated.detail } };
    },
    async reconcileOperationIntent(_client, params) {
      const k = keyOf(params.workItemId, params.operationKey);
      const existing = rows.get(k);
      if (existing == null) return null;
      const updated: OperationIntentRow = {
        ...existing,
        status: params.status,
        publishRecordId: params.publishRecordId ?? existing.publishRecordId,
        detail: { ...existing.detail, ...params.detail },
      };
      rows.set(k, updated);
      return { ...updated, detail: { ...updated.detail } };
    },
    async getOperationIntent(_client, workItemId, operationKey) {
      const existing = rows.get(keyOf(workItemId, operationKey));
      return existing == null ? null : { ...existing, detail: { ...existing.detail } };
    },
    async listPendingOperationIntents(_client, workItemId) {
      return [...rows.values()].filter(
        (r) => r.workItemId === workItemId && r.status === "pending",
      );
    },
    async findInFlightMutatingIntent(_client, params) {
      const existing = rows.get(keyOf(params.workItemId, params.operationKey));
      if (
        existing != null &&
        existing.status === "pending" &&
        existing.detail[OPERATION_INTENT_MUTATING_KEY] === true &&
        !Object.hasOwn(existing.detail, OPERATION_INTENT_RESULT_KEY)
      ) {
        return { ...existing, detail: { ...existing.detail } };
      }
      return null;
    },
    async findRetainedDescriptionSurfaceIdentity() {
      return null;
    },
    async releaseUnsentInFlightIntent() {},
  };

  const mockClient = {
    async query(sql: string) {
      if (sql.includes("publish_records")) {
        return {
          rows: publishRecordPresent ? [{ id: "pub-rec-1" }] : [],
          rowCount: publishRecordPresent ? 1 : 0,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as PoolClient;

  return {
    store,
    mockClient,
    setPublishRecord(present: boolean) {
      publishRecordPresent = present;
    },
    getRow(workItemId: string, operationKey: string) {
      return rows.get(keyOf(workItemId, operationKey));
    },
    resetRowToPending(workItemId: string, operationKey: string) {
      const k = keyOf(workItemId, operationKey);
      const existing = rows.get(k);
      if (existing != null) {
        rows.set(k, { ...existing, status: "pending" });
      }
    },
    hasPublishRecord() {
      return publishRecordPresent;
    },
  };
}

function spockStatus(status: OperationIntentStatus | undefined): string {
  switch (status) {
    case undefined:
      return "Absent";
    case "pending":
      return "Pending";
    case "reconciled":
      return "Reconciled";
    case "failed":
      return "Failed";
    case "outcome_unknown":
      return "OutcomeUnknown";
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

export const operationIntentTarget: FuzzTarget = {
  name: "operation-intent",
  spec: "spec/operation_intent.spock",
  description: "Fuzzes publishOnce crash/retry/recovery protocol against operation_intent.spock",
  async run(options: PropertyOptions) {
    await property(
      gen.bool(),
      gen.array(stepGen, { minLength: 1, maxLength: 4 }),
      async (allowsUndefined: boolean, steps: IntentStep[]) => {
        const harness = createInMemoryIntentHarness();
        const workItemId = "wi-1";
        const operationKey = "op-key-1";
        let remoteAccepted = 0;
        let mutateCalls = 0;
        let inMutate = false;
        let sendStarted = false;

        const observe = () => {
          const row = harness.getRow(workItemId, operationKey);
          return {
            status: spockStatus(row?.status),
            mutating: row?.detail[OPERATION_INTENT_MUTATING_KEY] === true,
            send_started: row?.detail[OPERATION_INTENT_SEND_STARTED_KEY] === true || sendStarted,
            has_result: row != null && Object.hasOwn(row.detail, OPERATION_INTENT_RESULT_KEY),
            terminal_unknown: row?.detail.unknownResolution === "terminal",
            publish_record_exists: harness.hasPublishRecord(),
            remote_accepted: remoteAccepted,
            mutate_calls: mutateCalls,
            in_mutate: inMutate,
          };
        };

        const trace = createSpockTrace().init(observe());

        for (const step of steps) {
          if (step.recordPublish && remoteAccepted > 0 && !harness.hasPublishRecord()) {
            harness.setPublishRecord(true);
            trace.step(observe(), "record_publish_after_accept", []);
          }

          let crashRequested = false;
          let stepMutated = false;
          let stepRecoveredFromExact = false;
          let stepRecoveredVoidFromPublishRecord = false;
          let stepFailedClosed = false;
          let stepRecoveredTruncated = false;
          let stepReturnedStashed = false;

          const rowBefore = harness.getRow(workItemId, operationKey);
          const hadRowBefore = rowBefore != null;
          const hadResultBefore =
            rowBefore != null && Object.hasOwn(rowBefore.detail, OPERATION_INTENT_RESULT_KEY);

          const wrappedStore: PublishIntentStore = {
            ...harness.store,
            async persistOperationIntent(client, params) {
              const existed = harness.getRow(params.workItemId, params.operationKey) != null;
              const res = await harness.store.persistOperationIntent(client, params);
              if (!existed) {
                trace.step(observe(), "persist_intent", []);
              }
              return res;
            },
            async mergeOperationIntentDetail(client, params) {
              if (crashRequested && Object.hasOwn(params.detail, OPERATION_INTENT_RESULT_KEY)) {
                inMutate = false;
                trace.step(observe(), "crash_after_remote_accept", []);
                throw Object.assign(new Error("simulated crash before stashing __result"), {
                  code: "ECONNRESET",
                });
              }
              return harness.store.mergeOperationIntentDetail(client, params);
            },
            async reconcileOperationIntent(client, params) {
              const res = await harness.store.reconcileOperationIntent(client, params);
              if (params.status === "reconciled") {
                if (params.detail?.reconciledFromPublishRecord === true) {
                  stepRecoveredVoidFromPublishRecord = true;
                } else if (stepMutated && inMutate) {
                  inMutate = false;
                  harness.setPublishRecord(true);
                  trace.step(observe(), "mutate_accept_and_reconcile", []);
                } else if (!hadResultBefore && stepRecoveredFromExact) {
                  trace.step(observe(), "recover_by_exact_evidence", []);
                }
              } else if (params.status === "failed" && inMutate) {
                inMutate = false;
                sendStarted = false;
                trace.step(observe(), "mutate_known_no_acceptance", []);
              } else if (params.status === "outcome_unknown") {
                if (inMutate) {
                  inMutate = false;
                  trace.step(observe(), "mutate_unknown_error", []);
                } else if (params.detail?.unknownResolution === "terminal") {
                  stepFailedClosed = true;
                }
              }
              return res;
            },
          };

          let publishSucceeded = false;
          let publishedValue: unknown;
          try {
            publishedValue = await publishOnce({
              store: wrappedStore,
              client: harness.mockClient,
              workItemId,
              operationKey,
              mutationKind: "github.pr_surface.postSummary",
              fence: fenceForEpoch(null),
              allowsUndefinedResult: allowsUndefined,
              isKnownNoAcceptanceError: (err) =>
                err instanceof Error && err.message === "known_422",
              mutate: async () => {
                stepMutated = true;
                mutateCalls += 1;
                inMutate = true;
                sendStarted = true;
                const row = harness.getRow(workItemId, operationKey);
                if (row != null && row.status === "failed") {
                  harness.resetRowToPending(workItemId, operationKey);
                }
                trace.step(observe(), "start_mutation", []);
                if (step.mutateBehavior === "known_no_accept") {
                  throw new Error("known_422");
                }
                if (step.mutateBehavior === "unknown_error") {
                  remoteAccepted += 1;
                  throw new Error("gateway_502");
                }
                if (step.mutateBehavior === "crash_after_accept") {
                  remoteAccepted += 1;
                  crashRequested = true;
                  return allowsUndefined ? undefined : "comment-123";
                }
                remoteAccepted += 1;
                return allowsUndefined ? undefined : "comment-123";
              },
              recover: async () => {
                if (step.recoverBehavior === "truncated") {
                  if (inMutate) {
                    inMutate = false;
                    await harness.store.reconcileOperationIntent(harness.mockClient, {
                      workItemId,
                      operationKey,
                      status: "outcome_unknown",
                      detail: { [OPERATION_INTENT_MUTATING_KEY]: false },
                    });
                    trace.step(observe(), "mutate_unknown_error", []);
                  }
                  stepRecoveredTruncated = true;
                  throw new AppError({
                    domain: "github",
                    kind: "recovery_scan_truncated",
                    message: "simulated truncated recovery scan",
                  });
                }
                if (remoteAccepted > 0 && step.recoverBehavior === "found") {
                  if (inMutate) {
                    inMutate = false;
                    await harness.store.reconcileOperationIntent(harness.mockClient, {
                      workItemId,
                      operationKey,
                      status: "outcome_unknown",
                      detail: { [OPERATION_INTENT_MUTATING_KEY]: false },
                    });
                    trace.step(observe(), "mutate_unknown_error", []);
                  }
                  stepRecoveredFromExact = true;
                  return {
                    kind: "reconciled",
                    value: allowsUndefined ? undefined : "comment-123",
                  };
                }
                return { kind: "absent" };
              },
            });
            publishSucceeded = true;
          } catch {}

          if (publishSucceeded) {
            assert.equal(publishedValue, allowsUndefined ? undefined : "comment-123");
            if (hadResultBefore) {
              stepReturnedStashed = true;
            }
          }

          if (stepReturnedStashed) {
            trace.step(observe(), "return_stashed_result", []);
          } else if (stepRecoveredVoidFromPublishRecord) {
            trace.step(observe(), "recover_void_from_publish_record", []);
          } else if (stepRecoveredTruncated) {
            trace.step(observe(), "recover_truncated_scan", []);
          } else if (stepFailedClosed) {
            trace.step(observe(), "fail_closed_unknown", []);
          } else if (!hadRowBefore) {
            assert.ok(harness.getRow(workItemId, operationKey) != null);
          }

          assert.ok(
            remoteAccepted <= 1,
            `publishOnce accepted remote mutation ${remoteAccepted} times (duplicate side effect!)`,
          );
          assert.ok(mutateCalls <= 5);
        }

        await assertConforms(trace, {
          spec: SPEC_PATH,
          model: allowsUndefined ? "void_safe" : "typed_safe",
        });
      },
    ).run({
      ...options,
      name: "operation-intent-conformance",
      testCommand: "npm run fuzz -- operation-intent",
    });
  },
};
