import {
  newQuickJSWASMModuleFromVariant,
  RELEASE_SYNC,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from "quickjs-emscripten";
import {
  CODE_MODE_CPU_BUDGET_MS,
  CODE_MODE_GUEST_HEAP_BYTES,
  CODE_MODE_GUEST_STACK_BYTES,
  CODE_MODE_INTERRUPT_CHECKS,
  CODE_MODE_MAX_ARRAY_ALLOCATION,
  CODE_MODE_MAX_SOURCE_BYTES,
  CODE_MODE_MAX_STRING_REPEAT,
  CODE_MODE_PENDING_JOBS_PER_PUMP,
  CODE_MODE_STATE_MAX_BYTES,
  CODE_MODE_TIMEOUT_MS,
} from "../../settings/index.ts";
import { CodeModeHostHalt, hostCancelHalt, isCodeModeHostHalt } from "./hostHalt.ts";
import type { CodeModeCapReason, CodeModeErrorCode } from "./hostHalt.ts";
import { injectLastExpressionReturn } from "./injectReturn.ts";
import { asJsonObject, asJsonValue, type JsonObject, utf8ByteLength } from "./json.ts";
import { errorMessage } from "../../errors/errorMessage.ts";

export type HostCall = (
  name: string,
  args: Record<string, unknown>,
  callId: string,
  signal: AbortSignal,
) => Promise<unknown>;

export type QuickJsCellParams = {
  readonly code: string;
  readonly state: JsonObject;
  readonly capabilityNames: readonly string[];
  readonly hostCall: HostCall;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly executionId: string;
};

export type QuickJsCellSuccess = {
  readonly ok: true;
  readonly output: unknown;
  readonly stagedState: JsonObject;
};

export type QuickJsCellFailure = {
  readonly ok: false;
  readonly error: {
    readonly code: CodeModeErrorCode;
    readonly message: string;
    readonly line?: number;
    readonly reason?: CodeModeCapReason;
  };
};

export type QuickJsCellResult = QuickJsCellSuccess | QuickJsCellFailure;

let wasmModule: Promise<QuickJSWASMModule> | undefined;

function loadWasm() {
  wasmModule ??= newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
  return ((pinnedReturn: Promise<QuickJSWASMModule>) => pinnedReturn)(wasmModule);
}

function dumpError(vm: QuickJSContext, handle: QuickJSHandle) {
  const dumped: unknown = vm.dump(handle);
  if (typeof dumped === "string")
    return ((pinnedReturn: { name?: string; message: string }) => pinnedReturn)({
      message: dumped,
    });
  if (typeof dumped === "number" || typeof dumped === "boolean") {
    return ((pinnedReturn: { name?: string; message: string }) => pinnedReturn)({
      message: String(dumped),
    });
  }
  if (dumped && typeof dumped === "object") {
    const row = dumped as { name?: unknown; message?: unknown };
    const message = typeof row.message === "string" ? row.message : JSON.stringify(dumped);
    return ((pinnedReturn: { name?: string; message: string }) => pinnedReturn)({
      name: typeof row.name === "string" ? row.name : undefined,
      message: message ?? "unknown error",
    });
  }
  return ((pinnedReturn: { name?: string; message: string }) => pinnedReturn)({
    message: "unknown error",
  });
}

function mapGuestFailure(error: { name?: string; message: string }) {
  const message = error.message;
  const lower = message.toLowerCase();
  if (/interrupted/i.test(lower) || error.name === "InternalError") {
    return ((pinnedReturn: {
      code: CodeModeErrorCode;
      message: string;
      reason?: CodeModeCapReason;
    }) => pinnedReturn)({
      code: "EXECUTION_BUDGET_EXCEEDED",
      message: "Execution interrupt budget exceeded",
      reason: "guest_cpu",
    });
  }
  if (/out of memory|memory limit|stack overflow/i.test(lower)) {
    return ((pinnedReturn: {
      code: CodeModeErrorCode;
      message: string;
      reason?: CodeModeCapReason;
    }) => pinnedReturn)({ code: "LIMIT_EXCEEDED", message });
  }
  if (/LIMIT_EXCEEDED/.test(message)) {
    return ((pinnedReturn: {
      code: CodeModeErrorCode;
      message: string;
      reason?: CodeModeCapReason;
    }) => pinnedReturn)({ code: "LIMIT_EXCEEDED", message, reason: "allocation" });
  }
  if (/ACCESS_DENIED|FILE_NOT_FOUND|SEARCH_TRUNCATED|TOOL_INPUT_INVALID|UNKNOWN:/.test(message)) {
    return ((pinnedReturn: {
      code: CodeModeErrorCode;
      message: string;
      reason?: CodeModeCapReason;
    }) => pinnedReturn)({ code: "TOOL_FAILURE", message });
  }
  if (error.name === "SyntaxError") {
    return ((pinnedReturn: {
      code: CodeModeErrorCode;
      message: string;
      reason?: CodeModeCapReason;
    }) => pinnedReturn)({ code: "SYNTAX_ERROR", message });
  }
  return ((pinnedReturn: {
    code: CodeModeErrorCode;
    message: string;
    reason?: CodeModeCapReason;
  }) => pinnedReturn)({ code: "EXECUTION_ERROR", message });
}

type JsonParserHandles = {
  readonly jsonObject: QuickJSHandle;
  readonly parseFn: QuickJSHandle;
};

function createJsonParserHandles(vm: QuickJSContext) {
  const jsonObject = vm.getProp(vm.global, "JSON");
  const parseFn = vm.getProp(jsonObject, "parse");
  return ((pinnedReturn: JsonParserHandles) => pinnedReturn)({ jsonObject, parseFn });
}

function jsonToHandle(vm: QuickJSContext, parser: JsonParserHandles, value: unknown) {
  const json = JSON.stringify(value);
  if (json == null) return ((pinnedReturn: QuickJSHandle) => pinnedReturn)(vm.null);
  const jsonStr = vm.newString(json);
  const result = vm.callFunction(parser.parseFn, parser.jsonObject, jsonStr);
  jsonStr.dispose();
  if (result.error) {
    const dumped = dumpError(vm, result.error);
    result.error.dispose();
    throw new CodeModeHostHalt("EXECUTION_ERROR", dumped.message);
  }
  return ((pinnedReturn: QuickJSHandle) => pinnedReturn)(result.value);
}

function haltFromInterrupt(reason: "abort" | "cpu" | "timeout") {
  if (reason === "cpu") {
    return ((pinnedReturn: CodeModeHostHalt) => pinnedReturn)(
      new CodeModeHostHalt("EXECUTION_BUDGET_EXCEEDED", "Execution interrupt budget exceeded", {
        reason: "guest_cpu",
      }),
    );
  }
  if (reason === "timeout") {
    return ((pinnedReturn: CodeModeHostHalt) => pinnedReturn)(
      new CodeModeHostHalt("TIMEOUT", `Code Mode exceeded ${CODE_MODE_TIMEOUT_MS}ms`, {
        reason: "cell_wall",
      }),
    );
  }
  return ((pinnedReturn: CodeModeHostHalt) => pinnedReturn)(hostCancelHalt());
}

function installLimits(vm: QuickJSContext) {
  const prelude = `
    (function () {
      const originalRepeat = String.prototype.repeat;
      String.prototype.repeat = function (count) {
        const n = Math.floor(Number(count));
        if (!Number.isFinite(n) || n < 0 || this.length * n > ${CODE_MODE_MAX_STRING_REPEAT}) {
          throw new RangeError("LIMIT_EXCEEDED: String.repeat allocation exceeds ${CODE_MODE_MAX_STRING_REPEAT} characters");
        }
        return originalRepeat.call(this, n);
      };
      const originalFrom = Array.from;
      Array.from = function () {
        const source = arguments[0];
        const length = source == null ? 0 : Number(source.length);
        if (Number.isFinite(length) && length > ${CODE_MODE_MAX_ARRAY_ALLOCATION}) {
          throw new RangeError("LIMIT_EXCEEDED: Array allocation exceeds ${CODE_MODE_MAX_ARRAY_ALLOCATION} elements");
        }
        return originalFrom.apply(this, arguments);
      };
      delete globalThis.eval;
      delete globalThis.Function;
      delete globalThis.fetch;
      delete globalThis.process;
      delete globalThis.require;
      delete globalThis.WebAssembly;
    })();
  `;
  const result = vm.evalCode(prelude);
  if (result.error) {
    const dumped = dumpError(vm, result.error);
    result.error.dispose();
    throw new CodeModeHostHalt("EXECUTION_ERROR", dumped.message);
  }
  result.value.dispose();
}

type CpuMeter = {
  interrupt: () => boolean;
  pause: () => void;
  resume: () => void;
  reason: () => "abort" | "cpu" | "timeout" | null;
  remainingWallMs: () => number;
  checkWallTimeout: () => "timeout" | null;
};

function createCpuMeter(params: QuickJsCellParams) {
  const cellDeadline = Date.now() + CODE_MODE_TIMEOUT_MS;
  let cpuUsed = 0;
  let sliceStart = Date.now();
  let hostDepth = 0;
  let checks = 0;
  let reason: "abort" | "cpu" | "timeout" | null = null;
  return ((pinnedReturn: CpuMeter) => pinnedReturn)({
    interrupt() {
      if (reason) return true;
      if (params.signal.aborted || !params.isCurrent()) {
        reason = "abort";
        return true;
      }
      if (Date.now() >= cellDeadline) {
        reason = "timeout";
        return true;
      }
      if (hostDepth > 0) return false;
      const now = Date.now();
      cpuUsed += now - sliceStart;
      sliceStart = now;
      checks += 1;
      if (cpuUsed > CODE_MODE_CPU_BUDGET_MS || checks > CODE_MODE_INTERRUPT_CHECKS) {
        reason = "cpu";
        return true;
      }
      return false;
    },
    pause() {
      if (hostDepth === 0) {
        cpuUsed += Date.now() - sliceStart;
      }
      hostDepth += 1;
    },
    resume() {
      hostDepth = Math.max(0, hostDepth - 1);
      if (hostDepth === 0) sliceStart = Date.now();
    },
    reason() {
      return reason;
    },
    remainingWallMs() {
      return Math.max(0, cellDeadline - Date.now());
    },
    checkWallTimeout() {
      if (Date.now() >= cellDeadline) {
        reason ??= "timeout";
        return "timeout";
      }
      return null;
    },
  });
}

type PumpWake = {
  readonly notify: () => void;
  readonly wait: () => Promise<void>;
};

function createPumpWake() {
  let pending = false;
  let resolver: (() => void) | null = null;
  return ((pinnedReturn: PumpWake) => pinnedReturn)({
    notify() {
      if (resolver) {
        const next = resolver;
        resolver = null;
        next();
        return;
      }
      pending = true;
    },
    wait() {
      if (pending) {
        pending = false;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        resolver = resolve;
      });
    },
  });
}

function installHostTools(
  vm: QuickJSContext,
  parser: JsonParserHandles,
  params: QuickJsCellParams,
  callSeq: { n: number },
  meter: CpuMeter,
  deferreds: QuickJSDeferredPromise[],
  onHostHalt: (error: CodeModeHostHalt) => void,
  wake: PumpWake,
) {
  const toolsHandle = vm.newObject();
  for (const name of params.capabilityNames) {
    const fn = vm.newFunction(name, (argsHandle) => {
      const deferred = vm.newPromise();
      deferreds.push(deferred);
      if (!vm.alive || !params.isCurrent() || params.signal.aborted) {
        onHostHalt(hostCancelHalt());
        wake.notify();
        return deferred.handle;
      }
      const dumped = argsHandle ? vm.dump(argsHandle) : {};
      const args = asJsonObject(dumped);
      const callId = `${params.executionId}:${name}:${(callSeq.n += 1)}`;
      meter.pause();
      void params
        .hostCall(name, args, callId, params.signal)
        .then((value) => {
          meter.resume();
          if (!vm.alive || !deferred.alive || !params.isCurrent()) {
            if (deferred.alive) deferred.dispose();
            wake.notify();
            return;
          }
          try {
            const handle = jsonToHandle(vm, parser, value);
            deferred.resolve(handle);
            handle.dispose();
          } catch (error) {
            if (isCodeModeHostHalt(error)) {
              onHostHalt(error);
              if (deferred.alive) deferred.dispose();
            } else {
              const errHandle = vm.newError(errorMessage(error));
              deferred.reject(errHandle);
              errHandle.dispose();
            }
          }
          wake.notify();
        })
        .catch((error) => {
          meter.resume();
          if (isCodeModeHostHalt(error)) {
            onHostHalt(error);
            if (deferred.alive) deferred.dispose();
            wake.notify();
            return;
          }
          if (!vm.alive || !deferred.alive || !params.isCurrent()) {
            if (deferred.alive) deferred.dispose();
            wake.notify();
            return;
          }
          const message = errorMessage(error);
          const errHandle = vm.newError(message);
          deferred.reject(errHandle);
          errHandle.dispose();
          wake.notify();
        });
      return deferred.handle;
    });
    vm.setProp(toolsHandle, name, fn);
    fn.dispose();
  }
  vm.setProp(vm.global, "tools", toolsHandle);
  toolsHandle.dispose();
}

function disposeResolved(entry: Awaited<ReturnType<QuickJSContext["resolvePromise"]>> | undefined) {
  if (!entry) return;
  if (entry.error) {
    if (entry.error.alive) entry.error.dispose();
  } else if (entry.value.alive) {
    entry.value.dispose();
  }
}

async function pumpUntilSettled(
  runtime: QuickJSRuntime,
  vm: QuickJSContext,
  promiseHandle: QuickJSHandle,
  params: QuickJsCellParams,
  meter: CpuMeter,
  hostHalt: { current: CodeModeHostHalt | null },
  wake: PumpWake,
) {
  let resolved: Awaited<ReturnType<QuickJSContext["resolvePromise"]>> | undefined;
  let pumpDone = false;
  void vm.resolvePromise(promiseHandle).then(
    (result) => {
      if (pumpDone) {
        disposeResolved(result);
        return;
      }
      resolved = result;
      wake.notify();
    },
    (error: unknown) => {
      if (pumpDone) return;
      hostHalt.current = new CodeModeHostHalt("EXECUTION_ERROR", errorMessage(error));
      wake.notify();
    },
  );
  const onAbort = () => wake.notify();
  params.signal.addEventListener("abort", onAbort, { once: true });
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  const armWakeTimer = () => {
    wakeTimer = setTimeout(
      () => {
        wake.notify();
        armWakeTimer();
      },
      Math.max(1, Math.min(25, meter.remainingWallMs())),
    );
  };
  armWakeTimer();
  try {
    while (true) {
      if (hostHalt.current) throw hostHalt.current;
      const interruptReason = meter.reason() ?? meter.checkWallTimeout();
      if (interruptReason) throw haltFromInterrupt(interruptReason);
      if (params.signal.aborted || !params.isCurrent()) {
        throw hostCancelHalt();
      }
      const jobs = runtime.executePendingJobs(CODE_MODE_PENDING_JOBS_PER_PUMP);
      if (jobs.error) {
        const dumped = dumpError(vm, jobs.error);
        const mapped = mapGuestFailure(dumped);
        jobs.dispose();
        throw new CodeModeHostHalt(
          mapped.code,
          mapped.message,
          mapped.reason == null ? undefined : { reason: mapped.reason },
        );
      }
      const executed = jobs.value;
      if (jobs.alive) jobs.dispose();
      const postInterruptReason = meter.reason();
      if (postInterruptReason) throw haltFromInterrupt(postInterruptReason);
      if (resolved !== undefined) {
        const finished = resolved;
        resolved = undefined;
        if (hostHalt.current) {
          disposeResolved(finished);
          throw hostHalt.current;
        }
        if (finished.error) {
          const dumped = dumpError(vm, finished.error);
          const mapped = mapGuestFailure(dumped);
          finished.error.dispose();
          throw new CodeModeHostHalt(
            mapped.code,
            mapped.message,
            mapped.reason == null ? undefined : { reason: mapped.reason },
          );
        }
        const output = vm.dump(finished.value);
        finished.value.dispose();
        return ((pinnedReturn: unknown) => pinnedReturn)(output);
      }
      if (executed > 0 && runtime.hasPendingJob()) {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        continue;
      }
      await wake.wait();
    }
  } finally {
    pumpDone = true;
    disposeResolved(resolved);
    resolved = undefined;
    clearTimeout(wakeTimer);
    params.signal.removeEventListener("abort", onAbort);
  }
}

function failResult(error: {
  code: CodeModeErrorCode;
  message: string;
  line?: number;
  reason?: CodeModeCapReason;
}) {
  return ((pinnedReturn: QuickJsCellFailure) => pinnedReturn)({
    ok: false,
    error: {
      code: error.code,
      message: error.message,
      ...(error.line != null ? { line: error.line } : {}),
      ...(error.reason != null ? { reason: error.reason } : {}),
    },
  });
}

export async function runQuickJsCell(params: QuickJsCellParams) {
  if (utf8ByteLength(params.code) > CODE_MODE_MAX_SOURCE_BYTES) {
    return ((pinnedReturn: QuickJsCellResult | Promise<QuickJsCellResult>) => pinnedReturn)(
      failResult({
        code: "LIMIT_EXCEEDED",
        message: `Source exceeds ${CODE_MODE_MAX_SOURCE_BYTES} bytes`,
        reason: "source_bytes",
      }),
    );
  }
  if (utf8ByteLength(params.state) > CODE_MODE_STATE_MAX_BYTES) {
    return ((pinnedReturn: QuickJsCellResult | Promise<QuickJsCellResult>) => pinnedReturn)(
      failResult({
        code: "LIMIT_EXCEEDED",
        message: `Explicit state exceeds ${CODE_MODE_STATE_MAX_BYTES} bytes`,
        reason: "state_bytes",
      }),
    );
  }
  const QuickJS = await loadWasm();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(CODE_MODE_GUEST_HEAP_BYTES);
  runtime.setMaxStackSize(CODE_MODE_GUEST_STACK_BYTES);
  const meter = createCpuMeter(params);
  runtime.setInterruptHandler(() => meter.interrupt());
  const vm = runtime.newContext();
  const parser = createJsonParserHandles(vm);
  const deferreds: QuickJSDeferredPromise[] = [];
  const hostHalt: { current: CodeModeHostHalt | null } = { current: null };
  const wake = createPumpWake();
  let evaluated: ReturnType<QuickJSContext["evalCode"]> | undefined;
  try {
    installLimits(vm);
    const stateHandle = jsonToHandle(vm, parser, params.state);
    vm.setProp(vm.global, "state", stateHandle);
    stateHandle.dispose();
    installHostTools(
      vm,
      parser,
      params,
      { n: 0 },
      meter,
      deferreds,
      (error) => {
        hostHalt.current = error;
      },
      wake,
    );
    const wrapped = `(async () => {\n${injectLastExpressionReturn(params.code)}\n})()`;
    evaluated = vm.evalCode(wrapped, "cell.js");
    const interruptReason = meter.reason();
    if (interruptReason) {
      return ((pinnedReturn: QuickJsCellResult | Promise<QuickJsCellResult>) => pinnedReturn)(
        failResult(haltFromInterrupt(interruptReason)),
      );
    }
    if (hostHalt.current)
      return ((pinnedReturn: QuickJsCellResult | Promise<QuickJsCellResult>) => pinnedReturn)(
        failResult(hostHalt.current),
      );
    if (evaluated.error) {
      const dumped = dumpError(vm, evaluated.error);
      const mapped = mapGuestFailure(dumped);
      return ((pinnedReturn: QuickJsCellResult | Promise<QuickJsCellResult>) => pinnedReturn)(
        failResult(mapped),
      );
    }
    const output = await pumpUntilSettled(
      runtime,
      vm,
      evaluated.value,
      params,
      meter,
      hostHalt,
      wake,
    );
    const stateProp = vm.getProp(vm.global, "state");
    const stateDump = vm.dump(stateProp);
    stateProp.dispose();
    const stagedState = asJsonValue(stateDump);
    if (typeof stagedState !== "object" || stagedState === null || Array.isArray(stagedState)) {
      return ((pinnedReturn: QuickJsCellResult | Promise<QuickJsCellResult>) => pinnedReturn)(
        failResult({
          code: "LIMIT_EXCEEDED",
          message: "Explicit state must remain a JSON object",
        }),
      );
    }
    return ((pinnedReturn: QuickJsCellResult | Promise<QuickJsCellResult>) => pinnedReturn)({
      ok: true,
      output,
      stagedState,
    });
  } catch (error) {
    if (isCodeModeHostHalt(error))
      return ((pinnedReturn: QuickJsCellResult | Promise<QuickJsCellResult>) => pinnedReturn)(
        failResult(error),
      );
    if (params.signal.aborted) {
      return ((pinnedReturn: QuickJsCellResult | Promise<QuickJsCellResult>) => pinnedReturn)(
        failResult(hostCancelHalt()),
      );
    }
    const message = errorMessage(error);
    if (/LIMIT_EXCEEDED/.test(message)) {
      return ((pinnedReturn: QuickJsCellResult | Promise<QuickJsCellResult>) => pinnedReturn)(
        failResult({ code: "LIMIT_EXCEEDED", message }),
      );
    }
    return ((pinnedReturn: QuickJsCellResult | Promise<QuickJsCellResult>) => pinnedReturn)(
      failResult({ code: "EXECUTION_ERROR", message }),
    );
  } finally {
    runtime.removeInterruptHandler();
    for (const deferred of deferreds) {
      if (deferred.alive) deferred.dispose();
    }
    if (evaluated?.alive) evaluated.dispose();
    if (parser.parseFn.alive) parser.parseFn.dispose();
    if (parser.jsonObject.alive) parser.jsonObject.dispose();
    if (vm.alive) vm.dispose();
    if (runtime.alive) runtime.dispose();
  }
}
