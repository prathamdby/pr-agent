import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { randomUUID } from "node:crypto";
import type { Tool as PiTool } from "@earendil-works/pi-ai";
import {
  CodemodeSandbox,
  renderDeclarations,
  type CodemodeJsonSchema,
  type CodemodeResult,
  type CodemodeTool,
} from "@earendil-works/pi-codemode";
import * as v from "valibot";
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
export const CODEMODE_MAX_OUTPUT_BYTES = 32 * 1024;
const CODEMODE_MAX_NESTED_CALLS = 64;
const CODEMODE_PREVIEW_CHARS = 1_024;
export const CODEMODE_MAX_WORKERS = 4;
export const CODEMODE_MAX_WORKERS_PER_TENANT = 2;
const CODEMODE_WORKER_WAIT_MS = 30_000;
export const CODEMODE_WATCHDOG_GRACE_MS = 250;
const DEFAULT_TENANT_KEY = "default";

function isForbiddenObjectKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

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

export type WorkerSlot = {
  readonly tenantKey: string;
  readonly release: () => void;
};

type WorkerWaiter = {
  readonly tenantKey: string;
  readonly grant: (slot: WorkerSlot) => void;
};

export type CodemodeWorkerPoolOptions = {
  readonly maxWorkers?: number;
  readonly maxWorkersPerTenant?: number;
  readonly waitTimeoutMs?: number;
};

export type CodemodeWorkerPoolSnapshot = {
  readonly activeTotal: number;
  readonly activeByTenant: Readonly<Record<string, number>>;
  readonly queuedTotal: number;
};

export type CodemodeWorkerPool = {
  readonly acquire: (tenantKey: string, signal?: AbortSignal) => Promise<WorkerSlot>;
  readonly snapshot: () => CodemodeWorkerPoolSnapshot;
};

export function createCodemodeWorkerPool(
  options: CodemodeWorkerPoolOptions = {},
): CodemodeWorkerPool {
  const maxWorkers = Math.max(1, options.maxWorkers ?? CODEMODE_MAX_WORKERS);
  const maxWorkersPerTenant = Math.max(
    1,
    Math.min(maxWorkers, options.maxWorkersPerTenant ?? CODEMODE_MAX_WORKERS_PER_TENANT),
  );
  const waitTimeoutMs = Math.max(1, options.waitTimeoutMs ?? CODEMODE_WORKER_WAIT_MS);

  let activeTotal = 0;
  const activeByTenant = new Map<string, number>();
  const waitersByTenant = new Map<string, WorkerWaiter[]>();
  const tenantOrder: string[] = [];

  function totalQueued(): number {
    let count = 0;
    for (const queue of waitersByTenant.values()) {
      count += queue.length;
    }
    return count;
  }

  function removeWaiter(tenantKey: string, waiter: WorkerWaiter): void {
    const queue = waitersByTenant.get(tenantKey);
    if (!queue) return;
    const index = queue.indexOf(waiter);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) {
      waitersByTenant.delete(tenantKey);
      const orderIndex = tenantOrder.indexOf(tenantKey);
      if (orderIndex >= 0) tenantOrder.splice(orderIndex, 1);
    }
  }

  function popNextEligibleWaiter(): WorkerWaiter | null {
    for (let checked = 0; checked < tenantOrder.length; checked += 1) {
      const candidateTenant = tenantOrder.shift();
      if (candidateTenant === undefined) break;
      const queue = waitersByTenant.get(candidateTenant);
      if (!queue || queue.length === 0) {
        waitersByTenant.delete(candidateTenant);
        continue;
      }
      const tenantActive = activeByTenant.get(candidateTenant) ?? 0;
      if (tenantActive < maxWorkersPerTenant) {
        const waiter = queue.shift();
        if (queue.length > 0) {
          tenantOrder.push(candidateTenant);
        } else {
          waitersByTenant.delete(candidateTenant);
        }
        if (waiter) return waiter;
      } else {
        tenantOrder.push(candidateTenant);
      }
    }
    return null;
  }

  function makeSlot(tenantKey: string): WorkerSlot {
    let released = false;
    return {
      tenantKey,
      release() {
        if (released) return;
        released = true;
        const current = activeByTenant.get(tenantKey) ?? 0;
        if (current <= 1) {
          activeByTenant.delete(tenantKey);
        } else {
          activeByTenant.set(tenantKey, current - 1);
        }
        activeTotal = Math.max(0, activeTotal - 1);

        while (activeTotal < maxWorkers) {
          const next = popNextEligibleWaiter();
          if (next === null) break;
          activeTotal += 1;
          activeByTenant.set(next.tenantKey, (activeByTenant.get(next.tenantKey) ?? 0) + 1);
          next.grant(makeSlot(next.tenantKey));
        }
      },
    };
  }

  return {
    acquire(rawTenantKey: string, signal?: AbortSignal): Promise<WorkerSlot> {
      const tenantKey = rawTenantKey.trim() || DEFAULT_TENANT_KEY;
      if (signal?.aborted) {
        return Promise.reject(new DOMException("Aborted", "AbortError"));
      }
      const tenantActive = activeByTenant.get(tenantKey) ?? 0;
      if (activeTotal < maxWorkers && tenantActive < maxWorkersPerTenant) {
        activeTotal += 1;
        activeByTenant.set(tenantKey, tenantActive + 1);
        return Promise.resolve(makeSlot(tenantKey));
      }

      return new Promise<WorkerSlot>((resolve, reject) => {
        let settled = false;

        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          removeWaiter(tenantKey, waiter);
          cleanup();
          reject(new DOMException("Aborted", "AbortError"));
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          removeWaiter(tenantKey, waiter);
          cleanup();
          logWarn("codemode_worker_wait_timeout", {
            tenantKey,
            activeWorkers: activeTotal,
            tenantActiveWorkers: activeByTenant.get(tenantKey) ?? 0,
            maxWorkers,
            maxWorkersPerTenant,
            queueDepth: totalQueued(),
            waitTimeoutMs,
          });
          reject(
            new AppError({
              domain: "tool",
              kind: "codemode_worker_busy",
              message: `Codemode worker capacity busy after ${waitTimeoutMs}ms; retry or call workspace tools directly.`,
            }),
          );
        }, waitTimeoutMs);
        timer.unref();
        const waiter: WorkerWaiter = {
          tenantKey,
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
        let queue = waitersByTenant.get(tenantKey);
        if (!queue) {
          queue = [];
          waitersByTenant.set(tenantKey, queue);
          tenantOrder.push(tenantKey);
        }
        queue.push(waiter);
        logWarn("codemode_worker_wait_queued", {
          tenantKey,
          activeWorkers: activeTotal,
          tenantActiveWorkers: tenantActive,
          maxWorkers,
          maxWorkersPerTenant,
          queueDepth: totalQueued(),
          waitTimeoutMs,
        });
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    snapshot() {
      const byTenant: Record<string, number> = {};
      for (const [key, value] of activeByTenant.entries()) {
        byTenant[key] = value;
      }
      return {
        activeTotal,
        activeByTenant: byTenant,
        queuedTotal: totalQueued(),
      };
    },
  };
}

const defaultWorkerPool = createCodemodeWorkerPool();

function asToolArgs(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function assertNoForbiddenObjectKeys(value: unknown, path = "$"): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenObjectKeys(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (isForbiddenObjectKey(key)) {
      throw new AppError({
        domain: "tool",
        kind: "input_validation_failed",
        message: `Forbidden property "${key}" at ${path}`,
      });
    }
    assertNoForbiddenObjectKeys(Reflect.get(value, key), `${path}.${key}`);
  }
}

function sanitizeStoreValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeStoreValue);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const clean: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (isForbiddenObjectKey(key)) continue;
    clean[key] = sanitizeStoreValue(Reflect.get(value, key));
  }
  return clean;
}

type AnyValibotSchema = v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>;

function compilePrimitiveSchema(
  typeName: string,
  schema: Record<string, unknown>,
): AnyValibotSchema {
  if (typeName === "string") {
    const actions: v.PipeItem<string, string, v.BaseIssue<unknown>>[] = [];
    if (typeof schema.minLength === "number" && Number.isFinite(schema.minLength)) {
      actions.push(v.minLength(schema.minLength));
    }
    if (typeof schema.maxLength === "number" && Number.isFinite(schema.maxLength)) {
      actions.push(v.maxLength(schema.maxLength));
    }
    if (typeof schema.pattern === "string" && schema.pattern.length > 0) {
      try {
        actions.push(v.regex(new RegExp(schema.pattern)));
      } catch {
        return v.string();
      }
    }
    return actions.length > 0 ? v.pipe(v.string(), ...actions) : v.string();
  }
  if (typeName === "integer" || typeName === "number") {
    const actions: v.PipeItem<number, number, v.BaseIssue<unknown>>[] = [v.finite()];
    if (typeName === "integer") {
      actions.push(v.integer());
    }
    if (typeof schema.minimum === "number" && Number.isFinite(schema.minimum)) {
      actions.push(v.minValue(schema.minimum));
    }
    if (typeof schema.maximum === "number" && Number.isFinite(schema.maximum)) {
      actions.push(v.maxValue(schema.maximum));
    }
    return v.pipe(v.number(), ...actions);
  }
  if (typeName === "boolean") {
    return v.boolean();
  }
  if (typeName === "null") {
    return v.null();
  }
  if (typeName === "array") {
    const itemSchema = isRecord(schema.items)
      ? compileJsonSchemaToValibot(schema.items)
      : v.unknown();
    const actions: v.PipeItem<unknown[], unknown[], v.BaseIssue<unknown>>[] = [];
    if (typeof schema.minItems === "number" && Number.isFinite(schema.minItems)) {
      actions.push(v.minLength(schema.minItems));
    }
    if (typeof schema.maxItems === "number" && Number.isFinite(schema.maxItems)) {
      actions.push(v.maxLength(schema.maxItems));
    }
    return actions.length > 0 ? v.pipe(v.array(itemSchema), ...actions) : v.array(itemSchema);
  }
  if (typeName === "object") {
    const rawProps = isRecord(schema.properties) ? schema.properties : {};
    const requiredSet = new Set(
      Array.isArray(schema.required)
        ? schema.required.filter((item): item is string => typeof item === "string")
        : [],
    );
    const entries: Record<string, AnyValibotSchema> = {};
    for (const [propKey, propSchema] of Object.entries(rawProps)) {
      if (isForbiddenObjectKey(propKey)) continue;
      const compiled = compileJsonSchemaToValibot(propSchema);
      entries[propKey] = requiredSet.has(propKey) ? compiled : v.optional(compiled);
    }
    return schema.additionalProperties === false ? v.strictObject(entries) : v.object(entries);
  }
  return v.unknown();
}

export function compileJsonSchemaToValibot(schema: unknown): AnyValibotSchema {
  if (!isRecord(schema)) return v.unknown();
  if (Object.hasOwn(schema, "const")) {
    const literalValue = schema.const;
    if (
      typeof literalValue === "string" ||
      typeof literalValue === "number" ||
      typeof literalValue === "boolean"
    ) {
      return v.literal(literalValue);
    }
    if (literalValue === null) return v.null();
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const literals: AnyValibotSchema[] = [];
    for (const option of schema.enum) {
      if (typeof option === "string" || typeof option === "number" || typeof option === "boolean") {
        literals.push(v.literal(option));
      } else if (option === null) {
        literals.push(v.null());
      }
    }
    if (literals.length === 1 && literals[0]) return literals[0];
    if (literals.length > 1) return v.union(literals);
  }
  const unionBranches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : null;
  if (unionBranches !== null && unionBranches.length > 0) {
    const compiledBranches = unionBranches.map((branch) => compileJsonSchemaToValibot(branch));
    if (compiledBranches.length === 1 && compiledBranches[0]) return compiledBranches[0];
    return v.union(compiledBranches);
  }
  if (Array.isArray(schema.type)) {
    const types = schema.type.filter((item): item is string => typeof item === "string");
    if (types.length === 1 && types[0]) return compilePrimitiveSchema(types[0], schema);
    if (types.length > 1) {
      return v.union(types.map((typeName) => compilePrimitiveSchema(typeName, schema)));
    }
  }
  if (typeof schema.type === "string") {
    return compilePrimitiveSchema(schema.type, schema);
  }
  if (isRecord(schema.properties)) {
    return compilePrimitiveSchema("object", schema);
  }
  return v.unknown();
}

export function validateCodemodeToolInput(
  toolName: string,
  validator: AnyValibotSchema,
  rawArgs: unknown,
): Record<string, unknown> {
  assertNoForbiddenObjectKeys(rawArgs);
  const candidate = rawArgs === undefined ? {} : rawArgs;
  if (!isRecord(candidate)) {
    throw new AppError({
      domain: "tool",
      kind: "input_validation_failed",
      message: `Invalid arguments for ${toolName}: expected an object`,
    });
  }
  const parsed = v.safeParse(validator, candidate);
  if (!parsed.success) {
    const issue = parsed.issues[0];
    const path = issue.path?.map((segment) => String(segment.key)).join(".") || "args";
    throw new AppError({
      domain: "tool",
      kind: "input_validation_failed",
      message: `Invalid arguments for ${toolName} (${path}): ${issue.message}`,
    });
  }
  return isRecord(parsed.output) ? parsed.output : {};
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

function sliceUtf8ToByteLimit(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let end = low;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

export function capCodemodeOutputBytes(
  text: string,
  maxBytes: number = CODEMODE_MAX_OUTPUT_BYTES,
): string {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= maxBytes) return text;
  const trailer = `\n[truncated: capped at ${maxBytes} bytes; filter or slice inside the script]`;
  const trailerBytes = Buffer.byteLength(trailer, "utf8");
  if (trailerBytes >= maxBytes) {
    return sliceUtf8ToByteLimit(trailer, maxBytes);
  }
  return `${sliceUtf8ToByteLimit(text, maxBytes - trailerBytes)}${trailer}`;
}

function appendBoundedChunk(
  chunks: string[],
  state: { bytes: number; truncated: boolean },
  chunk: string,
  maxBytes: number,
): void {
  if (chunk.length === 0 || state.truncated) return;
  const sepBytes = chunks.length > 0 ? 1 : 0;
  const remaining = maxBytes - state.bytes - sepBytes;
  if (remaining <= 0) {
    state.truncated = true;
    return;
  }
  const chunkBytes = Buffer.byteLength(chunk, "utf8");
  if (chunkBytes <= remaining) {
    chunks.push(chunk);
    state.bytes += sepBytes + chunkBytes;
    return;
  }
  chunks.push(sliceUtf8ToByteLimit(chunk, remaining));
  state.bytes = maxBytes;
  state.truncated = true;
}

function formatCodemodeOutput(result: CodemodeResult): string {
  const chunks: string[] = [];
  const state = { bytes: 0, truncated: false };
  const trailer = `\n[truncated: capped at ${CODEMODE_MAX_OUTPUT_BYTES} bytes; filter or slice inside the script]`;
  const contentBudget = CODEMODE_MAX_OUTPUT_BYTES - Buffer.byteLength(trailer, "utf8");

  for (const item of result.output) {
    if (item.type === "text" && item.text.length > 0) {
      appendBoundedChunk(chunks, state, item.text, contentBudget);
      if (state.truncated) break;
    }
  }
  if (result.ok) {
    if (!state.truncated && result.value !== undefined) {
      const valueText =
        typeof result.value === "string" ? result.value : serializeJson(result.value);
      appendBoundedChunk(chunks, state, valueText, contentBudget);
    }
    const joined = chunks.join("\n");
    return state.truncated ? `${joined}${trailer}` : capCodemodeOutputBytes(joined);
  }
  const errorHeader = result.error.name
    ? `[codemode ${result.error.kind} error: ${result.error.name}] ${result.error.message}`
    : `[codemode ${result.error.kind} error] ${result.error.message}`;
  appendBoundedChunk(chunks, state, errorHeader, contentBudget);
  if (result.error.stack) {
    appendBoundedChunk(chunks, state, result.error.stack, contentBudget);
  }
  const joined = chunks.join("\n");
  return state.truncated ? `${joined}${trailer}` : capCodemodeOutputBytes(joined);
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

export function resolveCodemodeTenantKey(params: {
  readonly tenantKey?: string | number;
  readonly workerPool?: CodemodeWorkerPool;
}): string {
  if (params.tenantKey !== undefined) return String(params.tenantKey);
  if (params.workerPool !== undefined) return DEFAULT_TENANT_KEY;
  return `session:${randomUUID()}`;
}

export function createCodemodeAgentTool(params: {
  readonly tools: readonly PiTool[];
  readonly executors: Record<string, AgentRunnerToolExecutor>;
  readonly hostSignal?: AbortSignal;
  readonly refreshBeforeTool?: (toolName: string) => Promise<void>;
  readonly timeoutMs?: number;
  readonly tenantKey?: string | number;
  readonly workerPool?: CodemodeWorkerPool;
  readonly watchdogGraceMs?: number;
}): CodemodeAgentToolHandle | undefined {
  const eligible = codemodeEligibleTools(params.tools);
  if (eligible.length === 0) return undefined;
  const piTool = buildCodemodePiToolFromEligible(eligible);
  const compiledInputValidators = new Map<string, AnyValibotSchema>(
    eligible.map((tool) => [tool.name, compileJsonSchemaToValibot(tool.parameters)]),
  );

  const sessionStore: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const activeSandboxes = new Set<CodemodeSandbox>();
  const workerPool = params.workerPool ?? defaultWorkerPool;
  const tenantKey = resolveCodemodeTenantKey({
    ...(params.tenantKey !== undefined ? { tenantKey: params.tenantKey } : {}),
    ...(params.workerPool !== undefined ? { workerPool: params.workerPool } : {}),
  });
  const runTimeoutMs =
    typeof params.timeoutMs === "number" && params.timeoutMs > 0
      ? Math.min(params.timeoutMs, CODEMODE_DEFAULT_TIMEOUT_MS)
      : CODEMODE_DEFAULT_TIMEOUT_MS;
  const watchdogGraceMs =
    typeof params.watchdogGraceMs === "number" && params.watchdogGraceMs >= 0
      ? params.watchdogGraceMs
      : CODEMODE_WATCHDOG_GRACE_MS;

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
              const validator = compiledInputValidators.get(tool.name) ?? v.unknown();
              const validatedArgs = validateCodemodeToolInput(tool.name, validator, nestedArgs);
              if (params.refreshBeforeTool) await params.refreshBeforeTool(tool.name);
              const result = await executor(validatedArgs, {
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

      const slot = await workerPool.acquire(tenantKey, execSignal);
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
      const watchdogAbort = new AbortController();
      const runSignal = combineAbortSignals([execSignal, watchdogAbort.signal]);
      let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
      const watchdogPromise = new Promise<CodemodeResult>((resolveWatchdog) => {
        watchdogTimer = setTimeout(() => {
          watchdogAbort.abort();
          logWarn("codemode_worker_watchdog_terminated", {
            tenantKey,
            timeoutMs: runTimeoutMs,
            watchdogGraceMs,
          });
          void sandbox.close().catch(() => undefined);
          resolveWatchdog({
            ok: false,
            error: {
              kind: "timeout",
              message: `Codemode execution exceeded ${runTimeoutMs}ms and was terminated by watchdog`,
            },
            output: [],
            calls: [],
          });
        }, runTimeoutMs + watchdogGraceMs);
        watchdogTimer.unref();
      });
      try {
        const executePromise = sandbox.execute(code, {
          signal: runSignal,
          timeoutMs: runTimeoutMs,
          store: sessionStore,
        });
        executePromise.catch(() => undefined);
        const result = await Promise.race([executePromise, watchdogPromise]);
        if (result.ok) {
          for (const key of Object.getOwnPropertyNames(result.storeWrites.set)) {
            if (isForbiddenObjectKey(key)) continue;
            sessionStore[key] = sanitizeStoreValue(result.storeWrites.set[key]);
          }
          for (const key of result.storeWrites.delete) {
            if (isForbiddenObjectKey(key)) continue;
            delete sessionStore[key];
          }
          for (const commit of pendingCommits.values()) {
            commit();
          }
        } else if (
          result.error.kind === "aborted" &&
          execSignal.aborted &&
          !watchdogAbort.signal.aborted
        ) {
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
        clearTimeout(watchdogTimer);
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
