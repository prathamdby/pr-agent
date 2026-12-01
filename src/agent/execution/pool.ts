import { Worker } from "node:worker_threads";
import {
  CODE_MODE_EXECUTOR_ACTIVE_LIMIT,
  CODE_MODE_EXECUTOR_IDLE_LIMIT,
  CODE_MODE_EXECUTOR_QUEUE_LENGTH,
  CODE_MODE_EXECUTOR_QUEUE_WAIT_MS,
  type CodeModeExecutorKind,
} from "../../settings/index.ts";
import { unrefTimer } from "../../util/unrefTimer.ts";
import { CodeModeHostHalt, encodeHostCallFailure, hostCancelHalt } from "./hostHalt.ts";
import type { QuickJsCellParams, QuickJsCellResult } from "./quickjsCell.ts";

type Waiter = {
  readonly kind: CodeModeExecutorKind;
  resolve: (lease: ExecutorLease) => void;
  readonly reject: (error: unknown) => void;
};

type IdleWorker = {
  readonly worker: Worker;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly onIdleDrop: () => void;
};

export type ExecutorLease = {
  readonly run: (params: QuickJsCellParams) => Promise<QuickJsCellResult>;
  readonly release: () => void;
};

const WORKER_IDLE_TTL_MS = 30_000;
const waiters: Waiter[] = [];
const idleWorkers: IdleWorker[] = [];
let active = 0;

function useWorkerThreads(kind: CodeModeExecutorKind) {
  switch (kind) {
    case "worker_threads":
      return ((pinnedReturn: boolean) => pinnedReturn)(true);
    case "in_process":
      return ((pinnedReturn: boolean) => pinnedReturn)(false);
    default: {
      const _exhaustive: never = kind;
      return ((pinnedReturn: boolean) => pinnedReturn)(_exhaustive);
    }
  }
}

function releaseSlot() {
  const next = waiters.shift();
  if (next) {
    next.resolve(createLease(next.kind));
    return;
  }
  active = Math.max(0, active - 1);
}

function createLease(kind: CodeModeExecutorKind) {
  let released = false;
  return ((pinnedReturn: ExecutorLease) => pinnedReturn)({
    async run(params) {
      if (useWorkerThreads(kind)) {
        return runInWorker(params);
      }
      const { runQuickJsCell } = await import("./quickjsCell.ts");
      return runQuickJsCell(params);
    },
    release() {
      if (released) return;
      released = true;
      releaseSlot();
    },
  });
}

function postToWorker(worker: Worker, message: unknown) {
  try {
    worker.postMessage(message);
  } catch {}
}

function detachIdleEntry(entry: IdleWorker) {
  clearTimeout(entry.timer);
  entry.worker.off("error", entry.onIdleDrop);
  entry.worker.off("exit", entry.onIdleDrop);
}

function checkoutWorker() {
  const idle = idleWorkers.pop();
  if (idle) {
    detachIdleEntry(idle);
    idle.worker.ref();
    return ((pinnedReturn: Worker) => pinnedReturn)(idle.worker);
  }
  return ((pinnedReturn: Worker) => pinnedReturn)(
    new Worker(new URL("./executorWorker.js", import.meta.url)),
  );
}

function parkWorker(worker: Worker) {
  if (idleWorkers.length >= CODE_MODE_EXECUTOR_IDLE_LIMIT) {
    void worker.terminate();
    return;
  }
  const onIdleDrop = () => {
    const index = idleWorkers.indexOf(entry);
    if (index >= 0) idleWorkers.splice(index, 1);
    detachIdleEntry(entry);
  };
  const timer = setTimeout(() => {
    onIdleDrop();
    void worker.terminate();
  }, WORKER_IDLE_TTL_MS);
  unrefTimer(timer);
  const entry: IdleWorker = { worker, timer, onIdleDrop };
  worker.on("error", onIdleDrop);
  worker.on("exit", onIdleDrop);
  worker.unref();
  idleWorkers.push(entry);
}

function canReuseWorkerAfter(result: QuickJsCellResult) {
  if (result.ok) return ((pinnedReturn: boolean) => pinnedReturn)(true);
  const code = result.error.code;
  return ((pinnedReturn: boolean) => pinnedReturn)(
    code !== "TIMEOUT" && code !== "EXECUTION_BUDGET_EXCEEDED" && code !== "LIMIT_EXCEEDED",
  );
}

async function runInWorker(params: QuickJsCellParams) {
  if (params.signal.aborted) throw hostCancelHalt();
  const worker = checkoutWorker();
  let settled = false;
  let reusable = false;
  let inFlightHostCalls = 0;
  let resolveResult!: (result: QuickJsCellResult) => void;
  let rejectResult!: (error: unknown) => void;
  const completed = new Promise<QuickJsCellResult>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  const succeed = (result: QuickJsCellResult) => {
    if (settled) return;
    settled = true;
    reusable =
      !params.signal.aborted &&
      params.isCurrent() &&
      inFlightHostCalls === 0 &&
      canReuseWorkerAfter(result);
    resolveResult(result);
  };
  const fail = (error: unknown) => {
    if (settled) return;
    settled = true;
    reusable = false;
    rejectResult(error);
  };
  const onAbort = () => {
    postToWorker(worker, { type: "abort", executionId: params.executionId });
    fail(hostCancelHalt());
  };
  const onMessage = (message: WorkerMessage) => {
    if (message.type === "hostCall") {
      if (settled || !params.isCurrent() || message.executionId !== params.executionId) {
        postToWorker(worker, {
          type: "hostResult",
          callId: message.callId,
          ok: false,
          error: "retired",
        });
        return;
      }
      inFlightHostCalls += 1;
      void params
        .hostCall(message.name, message.args, message.callId, params.signal)
        .then((value) => {
          inFlightHostCalls -= 1;
          if (settled) return;
          postToWorker(worker, {
            type: "hostResult",
            callId: message.callId,
            ok: true,
            value,
          });
        })
        .catch((error) => {
          inFlightHostCalls -= 1;
          if (settled) return;
          postToWorker(worker, {
            type: "hostResult",
            callId: message.callId,
            ...encodeHostCallFailure(error),
          });
        });
      return;
    }
    if (message.type === "done" && message.executionId === params.executionId) {
      succeed(message.result);
    }
  };
  const onError = (error: unknown) => fail(error);
  const onExit = (code: number) => {
    fail(
      new CodeModeHostHalt("EXECUTION_ERROR", `Executor worker exited before completion (${code})`),
    );
  };
  worker.on("message", onMessage);
  worker.on("error", onError);
  worker.on("exit", onExit);
  params.signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (params.signal.aborted) {
      onAbort();
    } else {
      postToWorker(worker, {
        type: "run",
        executionId: params.executionId,
        code: params.code,
        state: params.state,
        capabilityNames: params.capabilityNames,
      });
    }
    return ((pinnedReturn: QuickJsCellResult | Promise<QuickJsCellResult>) => pinnedReturn)(
      await completed,
    );
  } finally {
    params.signal.removeEventListener("abort", onAbort);
    worker.off("message", onMessage);
    if (reusable) {
      worker.off("error", onError);
      worker.off("exit", onExit);
      parkWorker(worker);
    } else {
      await worker.terminate();
      worker.off("error", onError);
      worker.off("exit", onExit);
    }
  }
}

type WorkerMessage =
  | {
      readonly type: "hostCall";
      readonly executionId: string;
      readonly callId: string;
      readonly name: string;
      readonly args: Record<string, unknown>;
    }
  | { readonly type: "done"; readonly executionId: string; readonly result: QuickJsCellResult };

export async function acquireExecutor(signal: AbortSignal, kind: CodeModeExecutorKind) {
  if (signal.aborted) {
    throw hostCancelHalt();
  }
  if (active < CODE_MODE_EXECUTOR_ACTIVE_LIMIT) {
    active += 1;
    return ((pinnedReturn: ExecutorLease | Promise<ExecutorLease>) => pinnedReturn)(
      createLease(kind),
    );
  }
  if (waiters.length >= CODE_MODE_EXECUTOR_QUEUE_LENGTH) {
    throw new CodeModeHostHalt("LIMIT_EXCEEDED", "Executor pool queue is full", {
      reason: "pool_queue",
    });
  }
  return ((pinnedReturn: ExecutorLease | Promise<ExecutorLease>) => pinnedReturn)(
    await new Promise<ExecutorLease>((resolve, reject) => {
      const waiter: Waiter = { kind, resolve, reject };
      waiters.push(waiter);
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        signal.removeEventListener("abort", onAbort);
        reject(
          new CodeModeHostHalt("TIMEOUT", "Timed out waiting for an executor", {
            reason: "pool_wait",
          }),
        );
      }, CODE_MODE_EXECUTOR_QUEUE_WAIT_MS);
      const onAbort = () => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        clearTimeout(timer);
        reject(hostCancelHalt());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const originalResolve = waiter.resolve;
      waiter.resolve = (lease) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        originalResolve(lease);
      };
    }),
  );
}
