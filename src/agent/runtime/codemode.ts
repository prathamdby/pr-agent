import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Tool as PiTool } from "@earendil-works/pi-ai";
import {
  CodemodeSandbox,
  renderDeclarations,
  type CodemodeJsonSchema,
  type CodemodeResult,
  type CodemodeTool,
} from "@earendil-works/pi-codemode";
import { AppError, errorMessage } from "../../errors/appError.ts";
import { logWarn } from "../../evlog.ts";
import { wrapUntrustedEvidence } from "../../prompts/shared.ts";
import { isToolFeedbackError, recordReviewMetric } from "../../review/run/reviewRunMetrics.ts";
import { CODEMODE_NESTED_WARN_AT } from "../../settings/index.ts";
import { isRecord } from "../../util/typeGuards.ts";
import { combineAbortSignals, type AgentRunnerToolExecutor } from "../providers.ts";

export const CODEMODE_TOOL_NAME = "codemode";

export const CODEMODE_WORKSPACE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "listChangedFiles",
  "readWorkspaceFile",
  "searchWorkspace",
  "findFiles",
  "getWorkspaceDiff",
  "getWorkspaceBlame",
  "resolveSymbol",
]);

export type CodemodeHostCallRecord = {
  readonly name: string;
  readonly ok: boolean;
  readonly duration_ms: number;
  readonly input: string;
  readonly output_preview: string;
  readonly error?: string;
};

export type CodemodeToolDetails = {
  readonly ok: boolean;
  readonly error?: string;
  readonly hostCalls: readonly CodemodeHostCallRecord[];
  readonly nestedCallCount: number;
};

const CODEMODE_MEMORY_LIMIT_BYTES = 128 * 1024 * 1024;
const CODEMODE_DEFAULT_TIMEOUT_MS = 60_000;
const CODEMODE_MAX_OUTPUT_CHARS = 32_000;
const CODEMODE_MAX_NESTED_CALLS = 64;
const CODEMODE_PREVIEW_CHARS = 1_024;
const CODEMODE_MAX_WORKERS = 4;
const CODEMODE_WORKER_WAIT_MS = 30_000;
const FORBIDDEN_STORE_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const WORKSPACE_OUTPUT_SCHEMAS: Readonly<Record<string, CodemodeJsonSchema>> = {
  listChangedFiles: {
    type: "object",
    required: ["files", "total", "truncated", "headSha", "continuation"],
    properties: {
      files: {
        type: "array",
        items: {
          type: "object",
          required: ["path", "status", "presentInCheckout"],
          properties: {
            path: { type: "string" },
            oldPath: { type: "string" },
            status: { type: "string" },
            presentInCheckout: { type: "boolean" },
          },
        },
      },
      total: { type: "integer" },
      truncated: { type: "boolean" },
      headSha: { type: "string" },
      continuation: { type: ["string", "null"] },
      warning: { type: "string" },
    },
  },
  readWorkspaceFile: {
    type: "object",
    required: ["path", "content"],
    properties: {
      path: { type: "string" },
      content: { type: ["string", "null"] },
      startLine: { type: "integer" },
      endLine: { type: "integer" },
      truncated: { type: "boolean" },
      truncationReason: { type: "string" },
      clampedLines: { type: "array", items: { type: "integer" } },
      deleted: { type: "boolean" },
      refused: { type: "boolean" },
      reason: { type: "string" },
      similarPaths: { type: "array", items: { type: "string" } },
      spilled: { type: "boolean" },
      note: { type: "string" },
      reviewThreads: { type: "array", items: { type: "object" } },
    },
  },
  searchWorkspace: {
    type: "object",
    required: ["matches", "truncated"],
    properties: {
      matches: {
        type: "array",
        items: {
          type: "object",
          required: ["path", "line", "text"],
          properties: {
            path: { type: "string" },
            line: { type: "integer" },
            text: { type: "string" },
          },
        },
      },
      files: {
        type: "array",
        items: {
          type: "object",
          required: ["path", "terms"],
          properties: {
            path: { type: "string" },
            terms: { type: "array", items: { type: "string" } },
          },
        },
      },
      truncated: { type: "boolean" },
      pathsSearched: { type: "integer" },
      filesScanned: { type: "integer" },
      filtered: { type: "boolean" },
      warning: { type: "string" },
    },
  },
  findFiles: {
    type: "object",
    required: ["paths", "truncated"],
    properties: {
      paths: { type: "array", items: { type: "string" } },
      truncated: { type: "boolean" },
    },
  },
  getWorkspaceDiff: {
    type: "object",
    required: ["path", "diff", "availability"],
    properties: {
      path: { type: "string" },
      diff: { type: "string" },
      availability: { type: "string" },
      reason: { type: "string" },
      currentPath: { type: "string" },
      truncated: { type: "boolean" },
      returnedBytes: { type: "integer" },
      truncationReason: { type: "string" },
      reviewThreads: { type: "array", items: { type: "object" } },
    },
  },
  getWorkspaceBlame: {
    type: "object",
    required: ["path", "blame"],
    properties: {
      path: { type: "string" },
      blame: { type: ["string", "null"] },
      deleted: { type: "boolean" },
      refused: { type: "boolean" },
      reason: { type: "string" },
      truncated: { type: "boolean" },
      returnedBytes: { type: "integer" },
      truncationReason: { type: "string" },
    },
  },
  resolveSymbol: {
    type: "object",
    required: ["name", "available", "matches"],
    properties: {
      name: { type: "string" },
      available: { type: "boolean" },
      matches: {
        type: "array",
        items: {
          type: "object",
          required: ["path", "line", "kind"],
          properties: {
            path: { type: "string" },
            line: { type: "integer" },
            kind: { type: "string" },
          },
        },
      },
      reason: { type: "string" },
    },
  },
};

type WorkerSlot = {
  readonly release: () => void;
};

type WorkerWaiter = {
  readonly grant: (slot: WorkerSlot) => void;
};

let activeCodemodeWorkers = 0;
const workerWaitQueue: WorkerWaiter[] = [];

function createWorkerSlot(): WorkerSlot {
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      const next = workerWaitQueue.shift();
      if (next) {
        next.grant(createWorkerSlot());
        return;
      }
      activeCodemodeWorkers = Math.max(0, activeCodemodeWorkers - 1);
    },
  };
}

function acquireWorkerSlot(signal: AbortSignal | undefined): Promise<WorkerSlot> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  if (activeCodemodeWorkers < CODEMODE_MAX_WORKERS) {
    activeCodemodeWorkers += 1;
    return Promise.resolve(createWorkerSlot());
  }
  return new Promise<WorkerSlot>((resolve, reject) => {
    let settled = false;
    const removeWaiter = () => {
      const index = workerWaitQueue.indexOf(waiter);
      if (index >= 0) workerWaitQueue.splice(index, 1);
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      removeWaiter();
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      removeWaiter();
      cleanup();
      logWarn("codemode_worker_wait_timeout", {
        activeWorkers: activeCodemodeWorkers,
        maxWorkers: CODEMODE_MAX_WORKERS,
        queueDepth: workerWaitQueue.length,
        waitTimeoutMs: CODEMODE_WORKER_WAIT_MS,
      });
      reject(
        new AppError({
          domain: "tool",
          kind: "codemode_worker_busy",
          message: `Codemode worker capacity busy after ${CODEMODE_WORKER_WAIT_MS}ms; retry or call workspace tools directly.`,
        }),
      );
    }, CODEMODE_WORKER_WAIT_MS);
    const waiter: WorkerWaiter = {
      grant(slot) {
        if (settled) {
          slot.release();
          return;
        }
        settled = true;
        cleanup();
        resolve(slot);
      },
    };
    workerWaitQueue.push(waiter);
    logWarn("codemode_worker_wait_queued", {
      activeWorkers: activeCodemodeWorkers,
      maxWorkers: CODEMODE_MAX_WORKERS,
      queueDepth: workerWaitQueue.length,
      waitTimeoutMs: CODEMODE_WORKER_WAIT_MS,
    });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function asToolArgs(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function safeRecordMetric(event: Parameters<typeof recordReviewMetric>[0]) {
  try {
    recordReviewMetric(event);
  } catch (error) {
    logWarn("review_metric_record_failed", {
      metricKind: event.kind,
      message: errorMessage(error),
    });
  }
}

function serializeJson(value: unknown): string {
  const encoded: unknown = JSON.stringify(value);
  return typeof encoded === "string" ? encoded : "";
}

function previewJson(value: unknown, maxChars = CODEMODE_PREVIEW_CHARS): string {
  let raw: string;
  if (typeof value === "string") raw = value;
  else {
    try {
      raw = serializeJson(value);
    } catch {
      raw = String(value);
    }
  }
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}...[+${raw.length - maxChars} chars]`;
}

function capOutput(text: string): string {
  if (text.length <= CODEMODE_MAX_OUTPUT_CHARS) return text;
  const head = text.slice(0, CODEMODE_MAX_OUTPUT_CHARS);
  return `${head}\n[truncated: ${text.length} total chars; filter or slice inside the script]`;
}

function formatCodemodeOutput(result: CodemodeResult): string {
  const chunks: string[] = [];
  for (const item of result.output) {
    if (item.type === "text" && item.text.length > 0) chunks.push(item.text);
  }
  if (result.ok) {
    if (result.value !== undefined) {
      chunks.push(typeof result.value === "string" ? result.value : serializeJson(result.value));
    }
    return capOutput(chunks.join("\n"));
  }
  const errorHeader = result.error.name
    ? `[codemode ${result.error.kind} error: ${result.error.name}] ${result.error.message}`
    : `[codemode ${result.error.kind} error] ${result.error.message}`;
  chunks.push(errorHeader);
  if (result.error.stack) chunks.push(result.error.stack);
  return capOutput(chunks.join("\n"));
}

function codemodeEligibleTools(tools: readonly PiTool[]): readonly PiTool[] {
  if (tools.some((tool) => tool.name === CODEMODE_TOOL_NAME)) return [];
  return tools.filter((tool) => CODEMODE_WORKSPACE_TOOL_NAMES.has(tool.name));
}

function stripSchemaDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSchemaDescriptions);
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "description") continue;
    out[key] = stripSchemaDescriptions(entry);
  }
  return out;
}

function toDeclaredCodemodeTools(tools: readonly PiTool[]): CodemodeTool[] {
  return tools.map((tool) => {
    const outputSchema = WORKSPACE_OUTPUT_SCHEMAS[tool.name];
    return {
      name: tool.name,
      inputSchema: stripSchemaDescriptions(tool.parameters) as CodemodeJsonSchema,
      ...(outputSchema ? { outputSchema } : {}),
      execute: async () => undefined,
    };
  });
}

function buildCodemodePiToolFromEligible(eligible: readonly PiTool[]): PiTool {
  const declarations = renderDeclarations({ tools: toDeclaredCodemodeTools(eligible) });
  const description = [
    "Run an async JavaScript program in an isolated sandbox to batch, filter, or cross-reference the read-only workspace tools declared above in one turn.",
    "Write raw JavaScript with top-level await (not a Markdown fence). Use Promise.all or Promise.allSettled for independent reads, text(value) to emit output, store(key, value) and load(key) to keep JSON data across codemode calls in this session, and exit() to finish early.",
    `Only the declared read-only tools.* helpers are available (matching the sibling tool contracts above); there is no filesystem, network, or mutation access. Output and return value cap at 32,000 chars, so filter and slice inside the script. One script can make at most ${CODEMODE_MAX_NESTED_CALLS} tools.* calls and every call past that throws, so pick the paths that matter and use another codemode call for the rest. Successful nested reads and available diffs inside codemode count as opened files for coverage, but do not grant line citations; call readWorkspaceFile or getWorkspaceDiff directly for unseeded lines you cite.`,
    "",
    declarations,
  ].join("\n");
  return {
    name: CODEMODE_TOOL_NAME,
    description,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: {
        code: {
          type: "string",
          description:
            "Async JavaScript source body with top-level await calling tools.<name>(args).",
        },
      },
    },
  };
}

export function buildCodemodePiTool(tools: readonly PiTool[]): PiTool | undefined {
  const eligible = codemodeEligibleTools(tools);
  if (eligible.length === 0) return undefined;
  return buildCodemodePiToolFromEligible(eligible);
}

export type CodemodeAgentToolHandle = {
  readonly piTool: PiTool;
  readonly agentTool: AgentTool;
  readonly closeActive: () => Promise<void>;
};

export function createCodemodeAgentTool(params: {
  readonly tools: readonly PiTool[];
  readonly executors: Record<string, AgentRunnerToolExecutor>;
  readonly hostSignal?: AbortSignal;
  readonly refreshBeforeTool?: (toolName: string) => Promise<void>;
  readonly timeoutMs?: number;
}): CodemodeAgentToolHandle | undefined {
  const eligible = codemodeEligibleTools(params.tools);
  if (eligible.length === 0) return undefined;
  const piTool = buildCodemodePiToolFromEligible(eligible);

  const sessionStore: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const activeSandboxes = new Set<CodemodeSandbox>();
  const runTimeoutMs =
    typeof params.timeoutMs === "number" && params.timeoutMs > 0
      ? Math.min(params.timeoutMs, CODEMODE_DEFAULT_TIMEOUT_MS)
      : CODEMODE_DEFAULT_TIMEOUT_MS;

  const agentTool: AgentTool = {
    name: piTool.name,
    label: piTool.name,
    description: piTool.description,
    parameters: piTool.parameters,
    prepareArguments: asToolArgs,
    executionMode: "sequential",
    execute: async (
      toolCallId,
      rawParams,
      loopSignal,
    ): Promise<AgentToolResult<CodemodeToolDetails>> => {
      const startedAt = Date.now();
      const args = asToolArgs(rawParams);
      const code = typeof args.code === "string" ? args.code : "";
      if (!code.trim()) {
        throw new AppError({
          domain: "tool",
          kind: "input_validation_failed",
          message: "codemode requires a non-empty JavaScript string in code.",
        });
      }
      const execSignal = combineAbortSignals([loopSignal, params.hostSignal]);
      const hostCalls: CodemodeHostCallRecord[] = [];
      const pendingCommits = new Map<string, () => void>();
      let nestedCallCount = 0;
      let nestedWarned = false;

      const sandboxTools: CodemodeTool[] = eligible.map((tool) => {
        const executor = params.executors[tool.name];
        return {
          name: tool.name,
          description: tool.description,
          inputSchema: tool.parameters as CodemodeJsonSchema,
          ...(WORKSPACE_OUTPUT_SCHEMAS[tool.name]
            ? { outputSchema: WORKSPACE_OUTPUT_SCHEMAS[tool.name] }
            : {}),
          execute: async (nestedArgs, toolCtx) => {
            nestedCallCount += 1;
            const callSeq = nestedCallCount;
            if (
              !nestedWarned &&
              callSeq >= CODEMODE_NESTED_WARN_AT &&
              callSeq <= CODEMODE_MAX_NESTED_CALLS
            ) {
              nestedWarned = true;
              logWarn("codemode_nested_calls_high", {
                nestedCallCount: callSeq,
                maxNestedCalls: CODEMODE_MAX_NESTED_CALLS,
                utilizationPct: Math.round((callSeq / CODEMODE_MAX_NESTED_CALLS) * 100),
                tool: tool.name,
              });
            }
            if (callSeq > CODEMODE_MAX_NESTED_CALLS) {
              if (callSeq === CODEMODE_MAX_NESTED_CALLS + 1) {
                logWarn("codemode_nested_calls_limit_exceeded", {
                  nestedCallCount: callSeq,
                  maxNestedCalls: CODEMODE_MAX_NESTED_CALLS,
                  tool: tool.name,
                });
              }
              throw new Error(
                `Codemode nested call limit (${CODEMODE_MAX_NESTED_CALLS}) exceeded; narrow the loop or split across turns.`,
              );
            }
            const callStartedAt = Date.now();
            if (!executor) {
              const message = `No executor registered for tool ${tool.name}`;
              hostCalls.push({
                name: tool.name,
                ok: false,
                duration_ms: Date.now() - callStartedAt,
                input: previewJson(nestedArgs),
                output_preview: "",
                error: message,
              });
              safeRecordMetric({
                kind: "tool_call",
                name: tool.name,
                ok: false,
                durationMs: Date.now() - callStartedAt,
                errorMessage: message,
              });
              throw new Error(message);
            }
            try {
              if (params.refreshBeforeTool) await params.refreshBeforeTool(tool.name);
              const result = await executor(asToolArgs(nestedArgs), {
                signal: combineAbortSignals([toolCtx.signal, loopSignal, params.hostSignal]),
                toolCallId: `${toolCallId}:cm:${callSeq}`,
                nestedInCodemode: true,
                stageCodemodeCommit: (key, commit) => {
                  pendingCommits.set(key, commit);
                },
              });
              const durationMs = Date.now() - callStartedAt;
              const serialized =
                result === undefined
                  ? ""
                  : typeof result === "string"
                    ? result
                    : serializeJson(result);
              hostCalls.push({
                name: tool.name,
                ok: true,
                duration_ms: durationMs,
                input: previewJson(nestedArgs),
                output_preview: previewJson(result),
              });
              safeRecordMetric({
                kind: "tool_call",
                name: tool.name,
                ok: true,
                durationMs,
                resultBytes: Buffer.byteLength(serialized, "utf8"),
                resultCharacters: serialized.length,
              });
              return result;
            } catch (error) {
              const durationMs = Date.now() - callStartedAt;
              const msg = errorMessage(error);
              hostCalls.push({
                name: tool.name,
                ok: false,
                duration_ms: durationMs,
                input: previewJson(nestedArgs),
                output_preview: "",
                error: msg,
              });
              safeRecordMetric({
                kind: "tool_call",
                name: tool.name,
                ok: false,
                ...(isToolFeedbackError(error) ? { feedback: true } : {}),
                durationMs,
                errorMessage: msg,
                error,
              });
              throw error;
            }
          },
        };
      });

      const slot = await acquireWorkerSlot(execSignal);
      const slotOwnership = { transferred: false };
      const sandbox = new CodemodeSandbox({
        tools: sandboxTools,
        timeoutMs: runTimeoutMs,
        memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
        acquireWorker: () => {
          slotOwnership.transferred = true;
          return slot.release;
        },
      });
      activeSandboxes.add(sandbox);
      try {
        const result = await sandbox.execute(code, {
          signal: execSignal,
          timeoutMs: runTimeoutMs,
          store: sessionStore,
        });
        if (result.ok) {
          for (const [key, value] of Object.entries(result.storeWrites.set)) {
            if (FORBIDDEN_STORE_KEYS.has(key)) continue;
            sessionStore[key] = value;
          }
          for (const key of result.storeWrites.delete) {
            if (FORBIDDEN_STORE_KEYS.has(key)) continue;
            delete sessionStore[key];
          }
          for (const commit of pendingCommits.values()) {
            commit();
          }
        } else if (result.error.kind === "aborted" && execSignal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const text = wrapUntrustedEvidence(
          `tool.${CODEMODE_TOOL_NAME}`,
          formatCodemodeOutput(result),
        );
        const durationMs = Date.now() - startedAt;
        safeRecordMetric({
          kind: "tool_call",
          name: CODEMODE_TOOL_NAME,
          ok: result.ok,
          ...(!result.ok && result.error.kind === "script" ? { feedback: true } : {}),
          durationMs,
          resultBytes: Buffer.byteLength(text, "utf8"),
          resultCharacters: text.length,
          ...(result.ok ? {} : { errorMessage: result.error.message }),
        });
        return {
          content: [{ type: "text", text }],
          ...(result.ok ? {} : { isError: true }),
          details: {
            ok: result.ok,
            ...(result.ok ? {} : { error: result.error.message }),
            hostCalls,
            nestedCallCount,
          },
        };
      } catch (error) {
        safeRecordMetric({
          kind: "tool_call",
          name: CODEMODE_TOOL_NAME,
          ok: false,
          ...(isToolFeedbackError(error) ? { feedback: true } : {}),
          durationMs: Date.now() - startedAt,
          errorMessage: errorMessage(error),
          error,
        });
        throw error;
      } finally {
        activeSandboxes.delete(sandbox);
        await sandbox.close().catch((error: unknown) => {
          logWarn("codemode_sandbox_close_failed", {
            message: errorMessage(error),
          });
        });
        if (!slotOwnership.transferred) slot.release();
      }
    },
  };

  return {
    piTool,
    agentTool,
    async closeActive() {
      const sandboxes = [...activeSandboxes];
      activeSandboxes.clear();
      await Promise.allSettled(sandboxes.map((sandbox) => sandbox.close()));
    },
  };
}
