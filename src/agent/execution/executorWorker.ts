import { parentPort } from "node:worker_threads";
import { decodeHostCallFailure, hostCancelHalt, type CodeModeHostHaltPayload } from "./hostHalt.ts";
import { runQuickJsCell } from "./quickjsCell.ts";
import type { JsonObject } from "./json.ts";
import type { QuickJsCellResult } from "./quickjsCell.ts";
import { errorMessage, toError } from "../../errors/errorMessage.ts";

if (!parentPort) {
  throw new Error("executorWorker must run as a worker thread");
}

const pending = new Map<
  string,
  {
    readonly executionId: string;
    readonly resolve: (value: unknown) => void;
    readonly reject: (error: unknown) => void;
  }
>();
const abortByExecution = new Map<string, AbortController>();

function rejectPendingForExecution(executionId: string, error: unknown) {
  for (const [callId, waiter] of pending) {
    if (waiter.executionId !== executionId) continue;
    pending.delete(callId);
    waiter.reject(error);
  }
}

type HostMessage =
  | {
      readonly type: "run";
      readonly executionId: string;
      readonly code: string;
      readonly state: JsonObject;
      readonly capabilityNames: readonly string[];
    }
  | {
      readonly type: "hostResult";
      readonly callId: string;
      readonly ok: boolean;
      readonly value?: unknown;
      readonly error?: string;
      readonly halt?: CodeModeHostHaltPayload;
    }
  | { readonly type: "abort"; readonly executionId: string };

parentPort.on("message", (message: HostMessage) => {
  if (message.type === "hostResult") {
    const waiter = pending.get(message.callId);
    if (!waiter) return;
    pending.delete(message.callId);
    if (message.ok) waiter.resolve(message.value);
    else waiter.reject(decodeHostCallFailure(message));
    return;
  }
  if (message.type === "abort") {
    abortByExecution.get(message.executionId)?.abort();
    rejectPendingForExecution(message.executionId, hostCancelHalt());
    return;
  }
  if (message.type === "run") {
    const controller = new AbortController();
    abortByExecution.set(message.executionId, controller);
    void runQuickJsCell({
      code: message.code,
      state: message.state,
      capabilityNames: message.capabilityNames,
      executionId: message.executionId,
      signal: controller.signal,
      isCurrent: () => !controller.signal.aborted,
      hostCall: (name, args, callId, signal) =>
        new Promise((resolve, reject) => {
          if (signal.aborted) {
            reject(hostCancelHalt());
            return;
          }
          pending.set(callId, { executionId: message.executionId, resolve, reject });
          parentPort?.postMessage({
            type: "hostCall",
            executionId: message.executionId,
            callId,
            name,
            args,
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker-thread ports have no origin.
          });
        }),
    })
      .then((result: QuickJsCellResult) => {
        abortByExecution.delete(message.executionId);
        rejectPendingForExecution(message.executionId, hostCancelHalt());
        parentPort?.postMessage({
          type: "done",
          executionId: message.executionId,
          result,
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker-thread ports have no origin.
        });
      })
      .catch((error: unknown) => {
        abortByExecution.delete(message.executionId);
        rejectPendingForExecution(message.executionId, toError(error));
        parentPort?.postMessage({
          type: "done",
          executionId: message.executionId,
          result: {
            ok: false,
            error: {
              code: "EXECUTION_ERROR",
              message: errorMessage(error),
            },
          },
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker-thread ports have no origin.
        });
      });
  }
});
