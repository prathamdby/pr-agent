import { CODE_MODE_HOST_IN_FLIGHT, CODE_MODE_MAX_TOOL_CALLS } from "../../settings/index.ts";
import { AppError, isAppError } from "../../errors/appError.ts";
import type { AppErrorCode, AppErrorKind } from "../../errors/appErrorCodes.ts";
import {
  idleAbortSignal,
  type HostCallOutcome,
  type HostCallTracer,
} from "../providers/interface.ts";
import type { AgentLifecycleEvent } from "../runtime/lifecycleEvents.ts";
import type { AgentSessionRole } from "../runtime/types.ts";
import type { EvidenceLedger } from "../../review/findings/evidenceLedger.ts";
import { CodeModeHostHalt, hostCancelHalt } from "../execution/hostHalt.ts";
import type { CodeModeInnerFailureKind, CodeModeToolCall } from "./result.ts";
import { CODE_MODE_WORKSPACE_TOOL_NAMES, type CodeModeCapabilityExecutors } from "./types.ts";
import {
  recordMarshalledEvidence,
  toGuestCapabilityResult,
  boundJsonValue,
} from "../execution/marshal.ts";
import { utf8ByteLength } from "../execution/json.ts";
import { errorMessage } from "../../errors/errorMessage.ts";

export type CodeModeCapabilityBridge = {
  readonly invoke: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
  readonly toolCalls: CodeModeToolCall[];
  readonly admittedHostCalls: number;
  readonly completedHostCalls: number;
  readonly transferredBytes: number;
};

const INNER_FAILURE_KIND = {
  ACCESS_DENIED: "access_denied",
  FILE_NOT_FOUND: "file_not_found",
  SEARCH_TRUNCATED: "search_truncated",
  TOOL_INPUT_INVALID: "tool_input_invalid",
} as const satisfies Record<CodeModeInnerFailureKind, AppErrorKind<"codemode">>;

const ACCESS_DENIED_CODES = new Set<AppErrorCode>([
  "pr_workspace.path_traversal",
  "pr_workspace.symlink_escape",
  "ask.sensitive_path_blocked",
  "triage.sensitive_path_blocked",
  "verification.sensitive_path_blocked",
]);

export function classifyCapabilityFailure(error: unknown) {
  if (isAppError(error)) {
    if (ACCESS_DENIED_CODES.has(error.code)) {
      return ((pinnedReturn: {
        readonly kind: CodeModeInnerFailureKind | "UNKNOWN";
        readonly message: string;
      }) => pinnedReturn)({ kind: "ACCESS_DENIED", message: error.message });
    }
    if (error.code === "tool.input_validation_failed") {
      return ((pinnedReturn: {
        readonly kind: CodeModeInnerFailureKind | "UNKNOWN";
        readonly message: string;
      }) => pinnedReturn)({ kind: "TOOL_INPUT_INVALID", message: error.message });
    }
  }
  const message = errorMessage(error);
  if (/not found|missing from checkout/i.test(message)) {
    return ((pinnedReturn: {
      readonly kind: CodeModeInnerFailureKind | "UNKNOWN";
      readonly message: string;
    }) => pinnedReturn)({ kind: "FILE_NOT_FOUND", message });
  }
  return ((pinnedReturn: {
    readonly kind: CodeModeInnerFailureKind | "UNKNOWN";
    readonly message: string;
  }) => pinnedReturn)({ kind: "UNKNOWN", message });
}

function emitInnerTool(
  emit: ((event: AgentLifecycleEvent) => void) | undefined,
  params: {
    readonly tool: string;
    readonly ok: boolean;
    readonly role?: AgentSessionRole;
    readonly provider?: string;
    readonly model?: string;
  },
) {
  if (!emit) return;
  emit({
    kind: "tool",
    role: params.role ?? "specialist",
    toolName: `codemode.${params.tool}`,
    ok: params.ok,
    provider: params.provider ?? "unknown",
    model: params.model ?? "unknown",
  });
}

type CloseHostCall = (outcome: HostCallOutcome) => void;

function openHostCallTrace(tracer: HostCallTracer | undefined, tool: string, input: unknown) {
  if (!tracer) return ((pinnedReturn: CloseHostCall | undefined) => pinnedReturn)(undefined);
  try {
    return ((pinnedReturn: CloseHostCall | undefined) => pinnedReturn)(tracer(tool, input));
  } catch {
    return ((pinnedReturn: CloseHostCall | undefined) => pinnedReturn)(undefined);
  }
}

function closeHostCallTrace(close: CloseHostCall | undefined, outcome: HostCallOutcome) {
  if (!close) return;
  try {
    close(outcome);
  } catch {}
}

export function createCodeModeCapabilityBridge(params: {
  readonly capabilities: CodeModeCapabilityExecutors;
  readonly signal?: AbortSignal;
  readonly emit?: (event: AgentLifecycleEvent) => void;
  readonly traceHostCall?: HostCallTracer;
  readonly role?: AgentSessionRole;
  readonly provider?: string;
  readonly model?: string;
  readonly evidenceLedger?: EvidenceLedger;
  readonly headSha?: string;
}) {
  const toolCalls: CodeModeToolCall[] = [];
  let admittedCalls = 0;
  let completedCalls = 0;
  let transferredBytes = 0;
  let inFlight = 0;
  const waiters: Array<() => void> = [];

  const atInFlightLimit = () => inFlight >= CODE_MODE_HOST_IN_FLIGHT;

  async function acquireInFlight(signal: AbortSignal) {
    while (!signal.aborted && atInFlightLimit()) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          reject(hostCancelHalt());
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiters.push(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
    }
    inFlight += 1;
  }

  function releaseInFlight() {
    inFlight = Math.max(0, inFlight - 1);
    waiters.shift()?.();
  }

  async function invoke(name: string, args: Record<string, unknown> = {}) {
    const signal = params.signal ?? idleAbortSignal();
    if (signal.aborted) {
      throw hostCancelHalt();
    }
    const toolName = CODE_MODE_WORKSPACE_TOOL_NAMES.find((candidate) => candidate === name);
    const executor = toolName === undefined ? undefined : params.capabilities[toolName];
    if (!executor) {
      throw new AppError({
        domain: "codemode",
        kind: "tool_failure",
        message: `UNKNOWN: capability ${name} is not available`,
        context: { tool: name, kind: "UNKNOWN" },
      });
    }
    if (admittedCalls >= CODE_MODE_MAX_TOOL_CALLS) {
      throw new CodeModeHostHalt(
        "LIMIT_EXCEEDED",
        `Workspace capability call budget exceeded (${CODE_MODE_MAX_TOOL_CALLS})`,
        { reason: "workspace_calls" },
      );
    }
    const callNumber = ++admittedCalls;
    const closeTrace = openHostCallTrace(params.traceHostCall, name, args);
    try {
      await acquireInFlight(signal);
    } catch (error) {
      closeHostCallTrace(closeTrace, {
        status: "error",
        errorKind: error instanceof CodeModeHostHalt ? error.code : "UNKNOWN",
      });
      throw error;
    }
    try {
      if (signal.aborted) throw hostCancelHalt();
      const output = await executor(args, {
        signal,
        toolCallId: `codemode:${name}:${callNumber}`,
        emit: params.emit,
        role: params.role,
        provider: params.provider,
        model: params.model,
      });
      toolCalls.push({ tool: name, status: "completed", input: args });
      completedCalls += 1;
      emitInnerTool(params.emit, {
        tool: name,
        ok: true,
        role: params.role,
        provider: params.provider,
        model: params.model,
      });
      const raw =
        name !== "listChangedFiles" &&
        output &&
        typeof output === "object" &&
        "truncated" in output &&
        output.truncated === true
          ? { ...output, failureKind: "SEARCH_TRUNCATED" }
          : output;
      const coverage =
        raw && typeof raw === "object" && "coverage" in raw ? raw.coverage : undefined;
      const bounded = boundJsonValue(raw);
      const guest = toGuestCapabilityResult(bounded.value, bounded.truncation, coverage);
      recordMarshalledEvidence(guest, {
        tool: name,
        ledger: params.evidenceLedger,
        headSha: params.headSha,
      });
      const guestBytes = utf8ByteLength(guest);
      transferredBytes += guestBytes;
      closeHostCallTrace(closeTrace, {
        status: "completed",
        output: guest,
        outputBytes: guestBytes,
      });
      return ((pinnedReturn: unknown) => pinnedReturn)(guest);
    } catch (error) {
      if (error instanceof CodeModeHostHalt) {
        closeHostCallTrace(closeTrace, { status: "error", errorKind: error.code });
        throw error;
      }
      const classified = classifyCapabilityFailure(error);
      closeHostCallTrace(closeTrace, { status: "error", errorKind: classified.kind });
      toolCalls.push({ tool: name, status: "error", input: args });
      emitInnerTool(params.emit, {
        tool: name,
        ok: false,
        role: params.role,
        provider: params.provider,
        model: params.model,
      });
      throw new AppError({
        domain: "codemode",
        kind: classified.kind === "UNKNOWN" ? "tool_failure" : INNER_FAILURE_KIND[classified.kind],
        message: `${classified.kind}: ${classified.message}`,
        context: { tool: name, kind: classified.kind },
        cause: error,
      });
    } finally {
      releaseInFlight();
    }
  }

  return ((pinnedReturn: CodeModeCapabilityBridge) => pinnedReturn)({
    invoke,
    toolCalls,
    get admittedHostCalls() {
      return admittedCalls;
    },
    get completedHostCalls() {
      return completedCalls;
    },
    get transferredBytes() {
      return transferredBytes;
    },
  });
}
