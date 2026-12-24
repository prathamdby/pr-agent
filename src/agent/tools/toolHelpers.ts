import type { Tool as PiTool } from "@earendil-works/pi-ai";
import { toJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { AppError } from "../../errors/appError.ts";
import { logInfo, logWarn } from "../../evlog.ts";
import { recordReviewMetric } from "../../review/run/reviewRunMetrics.ts";
import { formatValidationIssues } from "../../util/formatValidationIssues.ts";
import { isPlainObject, isRecord } from "../../util/typeGuards.ts";
import type { AgentRunnerToolExecutor, AgentToolCallContext } from "../providers.ts";

function closeObjects(node: unknown) {
  if (Array.isArray(node)) {
    for (const entry of node) closeObjects(entry);
    return;
  }
  if (!isRecord(node)) return;
  if (
    node.type === "object" &&
    isRecord(node.properties) &&
    !Object.hasOwn(node, "additionalProperties")
  ) {
    node.additionalProperties = false;
  }
  for (const value of Object.values(node)) closeObjects(value);
}

export function toToolParameters(schema: v.GenericSchema): PiTool["parameters"] {
  const json = toJsonSchema(schema, { errorMode: "ignore" });
  closeObjects(json);
  return json;
}

export const repoPathParam = v.pipe(
  v.string(),
  v.minLength(1),
  v.description("File path relative to the repository root, for example `src/app.ts`."),
);

export const startLineParam = v.optional(
  v.pipe(
    v.number(),
    v.integer(),
    v.gtValue(0),
    v.description("First line to return, 1-based. Omit to start at line 1."),
  ),
);

export const maxLinesParam = v.optional(
  v.pipe(
    v.number(),
    v.integer(),
    v.gtValue(0),
    v.description("Number of lines to return from startLine. Omit for the default window."),
  ),
);

export const literalQueryParam = v.pipe(
  v.string(),
  v.minLength(1),
  v.description("Exact text to find. Matched literally, not as a regular expression."),
);

export const maxResultsParam = v.pipe(
  v.number(),
  v.integer(),
  v.gtValue(0),
  v.description("Most matches to return."),
);

export type IdleSubmitState<T> = {
  submitted: boolean;
  lastValidationError: string | null;
  payload: T | null;
};

export function createIdleSubmitState<T>(): IdleSubmitState<T> {
  return { submitted: false, lastValidationError: null, payload: null };
}

export type ToolInputRepairKind =
  | "null_optional_dropped"
  | "stringified_json_array"
  | "stringified_json_object"
  | "object_wrapped_as_array"
  | "string_wrapped_as_array";

export type ParsedToolInput<T> =
  | { readonly ok: true; readonly value: T; readonly repairs: readonly ToolInputRepairKind[] }
  | { readonly ok: false; readonly error: string; readonly issues: readonly v.GenericIssue[] };

type SchemaNode = {
  readonly type?: string;
  readonly wrapped?: unknown;
  readonly entries?: Record<string, unknown>;
  readonly item?: unknown;
};

function baseNode(node: SchemaNode): SchemaNode {
  let current = node;
  while (
    (current.type === "optional" || current.type === "nullish" || current.type === "nullable") &&
    isPlainObject(current.wrapped)
  ) {
    current = current.wrapped;
  }
  return current;
}

function schemaNodeAtPath(schema: v.GenericSchema, dotPath: string): SchemaNode | null {
  let current: SchemaNode = schema;
  if (dotPath === "") return current;
  for (const segment of dotPath.split(".")) {
    const base = baseNode(current);
    if (base.type === "object" && isPlainObject(base.entries)) {
      const next: unknown = base.entries[segment];
      if (!isPlainObject(next)) return null;
      current = next;
    } else if (base.type === "array" && /^\d+$/.test(segment)) {
      if (!isPlainObject(base.item)) return null;
      current = base.item;
    } else {
      return null;
    }
  }
  return current;
}

function repairAt(
  node: SchemaNode,
  value: unknown,
): { readonly kind: ToolInputRepairKind; readonly value?: unknown } | null {
  if (value === null && (node.type === "optional" || node.type === "nullish")) {
    return { kind: "null_optional_dropped" };
  }
  const base = baseNode(node);
  if (base.type !== "array") return null;
  if (typeof value === "string" && value.trim().startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(value.trim());
      if (Array.isArray(parsed)) return { kind: "stringified_json_array", value: parsed };
    } catch {}
  }
  if (isPlainObject(value)) return { kind: "object_wrapped_as_array", value: [value] };
  if (
    typeof value === "string" &&
    isPlainObject(base.item) &&
    baseNode(base.item).type === "string"
  ) {
    return { kind: "string_wrapped_as_array", value: [value] };
  }
  return null;
}

type RepairTarget =
  | { readonly parent: Record<string, unknown>; readonly key: string }
  | { readonly parent: unknown[]; readonly key: number }
  | { readonly parent: null; readonly key: null };

function resolveRepairTarget(root: unknown, segments: readonly string[]): RepairTarget | null {
  if (segments.length === 0) return { parent: null, key: null };
  let current: unknown = root;
  for (const segment of segments.slice(0, -1)) {
    if (Array.isArray(current) && /^\d+$/.test(segment)) current = current[Number(segment)];
    else if (isPlainObject(current)) current = current[segment];
    else return null;
  }
  const last = segments[segments.length - 1];
  if (last == null) return null;
  if (Array.isArray(current) && /^\d+$/.test(last)) return { parent: current, key: Number(last) };
  if (isPlainObject(current)) return { parent: current, key: last };
  return null;
}

export function parseToolInput<TSchema extends v.GenericSchema>(
  schema: TSchema,
  raw: unknown,
  opts: { readonly toolName: string; readonly errorTitle?: string },
): ParsedToolInput<v.InferOutput<TSchema>> {
  const first = v.safeParse(schema, raw);
  if (first.success) return { ok: true, value: first.output, repairs: [] };

  const title = opts.errorTitle ?? "Tool input validation failed:";
  const failingPaths = new Set<string>(first.issues.map((issue) => v.getDotPath(issue) ?? ""));

  let candidate: unknown = structuredClone(raw);
  const repairs: ToolInputRepairKind[] = [];
  for (const path of failingPaths) {
    const node = schemaNodeAtPath(schema, path);
    if (node === null) continue;
    const target = resolveRepairTarget(candidate, path === "" ? [] : path.split("."));
    if (target === null) continue;
    const value = target.parent === null ? candidate : Reflect.get(target.parent, target.key);
    const repair = repairAt(node, value);
    if (repair === null) continue;
    if (repair.kind === "null_optional_dropped") {
      if (typeof target.key !== "string") continue;
      delete target.parent[target.key];
    } else if (target.parent === null) {
      candidate = repair.value;
    } else if (typeof target.key === "number") {
      target.parent[target.key] = repair.value;
    } else {
      target.parent[target.key] = repair.value;
    }
    repairs.push(repair.kind);
  }

  if (repairs.length === 0) {
    return { ok: false, error: formatValidationIssues(first.issues, title), issues: first.issues };
  }
  logInfo("tool_input_repaired", { tool: opts.toolName, repairs });
  recordReviewMetric({ kind: "tool_input_repaired", tool: opts.toolName, repairs });
  const second = v.safeParse(schema, candidate);
  if (!second.success) {
    logWarn("tool_input_repair_failed", {
      tool: opts.toolName,
      repairs,
      issueCount: second.issues.length,
    });
    return {
      ok: false,
      error: formatValidationIssues(second.issues, title),
      issues: second.issues,
    };
  }
  return { ok: true, value: second.output, repairs };
}

export type LocalTool<TResult = unknown> = {
  readonly description: string;
  readonly schema: v.GenericSchema;
  readonly execute: (name: string, raw: unknown, ctx?: AgentToolCallContext) => Promise<TResult>;
};

export function defineLocalTool<TSchema extends v.GenericSchema, TResult>(tool: {
  readonly description: string;
  readonly schema: TSchema;
  readonly run: (parsed: v.InferOutput<TSchema>, ctx?: AgentToolCallContext) => Promise<TResult>;
}): LocalTool<TResult> {
  return {
    description: tool.description,
    schema: tool.schema,
    execute: async (name, raw, ctx) => {
      const parsed = parseToolInput(tool.schema, raw, {
        toolName: name,
        errorTitle: `${name} validation failed:`,
      });
      if (!parsed.ok) {
        throw new AppError({
          domain: "tool",
          kind: "input_validation_failed",
          message: parsed.error,
          context: { toolName: name },
        });
      }
      return ctx != null ? tool.run(parsed.value, ctx) : tool.run(parsed.value);
    },
  };
}

export function toPiTool(
  name: string,
  t: Pick<LocalTool, "description" | "schema"> & { readonly run?: unknown },
): PiTool {
  return { name, description: t.description, parameters: toToolParameters(t.schema) };
}

export function toExecutor<TResult>(
  name: string,
  t: LocalTool<TResult>,
): (args: Parameters<AgentRunnerToolExecutor>[0], ctx?: AgentToolCallContext) => Promise<TResult> {
  return (args, ctx) => t.execute(name, args, ctx);
}

const HAS_JSON_ESCAPE_CANDIDATE_RE = /\\[nrt"'\\]/;
const AMBIGUOUS_BACKSLASH_RE =
  /\\\\|(?:^|[^A-Za-z0-9])[A-Za-z]:\\|\\[dDwWsSbB]|^\/(?:\\.|[^\\/])+\/[gimsuy]*$/;

function countControlChars(value: string): number {
  let count = 0;
  for (const ch of value) {
    if (ch === "\n" || ch === "\r" || ch === "\t") count += 1;
  }
  return count;
}

export function fixDoubleEscapedString(value: string): { text: string; fixed: boolean } {
  if (!HAS_JSON_ESCAPE_CANDIDATE_RE.test(value)) return { text: value, fixed: false };
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string" && parsed !== value) return { text: parsed, fixed: true };
    } catch {}
  }
  if (AMBIGUOUS_BACKSLASH_RE.test(value)) return { text: value, fixed: false };
  try {
    const parsed: unknown = JSON.parse(`"${value}"`);
    if (
      typeof parsed === "string" &&
      parsed !== value &&
      countControlChars(parsed) > countControlChars(value)
    ) {
      return { text: parsed, fixed: true };
    }
  } catch {}
  return { text: value, fixed: false };
}
