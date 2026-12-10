import * as v from "valibot";
import {
  DESCRIPTION_BODY_L_BULLET_MAX,
  DESCRIPTION_BODY_L_BULLET_MIN,
  DESCRIPTION_BODY_L_MAX_WORDS_PER_BULLET,
  DESCRIPTION_BODY_M_BULLET_MAX,
  DESCRIPTION_BODY_M_BULLET_MIN,
  DESCRIPTION_BODY_M_MAX_FILES,
  DESCRIPTION_BODY_M_MAX_LINE_CHANGES,
  DESCRIPTION_BODY_M_MAX_WORDS_PER_BULLET,
  DESCRIPTION_BODY_S_BULLET_MAX,
  DESCRIPTION_BODY_S_BULLET_MIN,
  DESCRIPTION_BODY_S_MAX_WORDS_PER_BULLET,
  DESCRIPTION_MAP_MAX_ENTRIES,
  DESCRIPTION_MAP_OMIT_MAX_FILES,
  DESCRIPTION_MAP_OMIT_MAX_LINE_CHANGES,
  DESCRIPTION_TITLE_MAX_LENGTH,
  MAX_DESCRIPTION_PAYLOAD_PR_FILES,
} from "../../settings/index.ts";
import { isRecord } from "../../util/typeGuards.ts";
import { fixDoubleEscapedString } from "../tools/toolHelpers.ts";

const descriptionPrTypeSchema = v.picklist([
  "Bug fix",
  "Tests",
  "Enhancement",
  "Documentation",
  "Other",
]);

const descriptionVisualKindSchema = v.picklist([
  "pseudocode",
  "call_tree",
  "component_tree",
  "file_tree",
  "mermaid",
  "diff",
  "full_block",
]);

const descriptionVisualLanguageSchema = v.picklist(["text", "tsx", "ts", "diff", "mermaid"]);

const descriptionVisualSchema = v.object({
  kind: descriptionVisualKindSchema,
  language: v.optional(descriptionVisualLanguageSchema),
  content: v.pipe(v.string(), v.minLength(1)),
});

const descriptionFileSchema = v.object({
  filename: v.pipe(v.string(), v.minLength(1)),
  changesTitle: v.pipe(v.string(), v.minLength(1)),
  changesSummary: v.optional(v.string()),
  label: v.optional(v.pipe(v.string(), v.minLength(1))),
});

export const descriptionPayloadSchema = v.object({
  title: v.pipe(v.string(), v.minLength(1)),
  type: v.pipe(v.array(descriptionPrTypeSchema), v.minLength(1)),
  description: v.pipe(v.string(), v.minLength(1)),
  visuals: v.optional(v.array(descriptionVisualSchema)),
  prFiles: v.optional(
    v.pipe(v.array(descriptionFileSchema), v.maxLength(MAX_DESCRIPTION_PAYLOAD_PR_FILES)),
  ),
});

export type DescriptionVisual = v.InferOutput<typeof descriptionVisualSchema>;
export type DescriptionPayload = v.InferOutput<typeof descriptionPayloadSchema>;
export type DescriptionPrFile = v.InferOutput<typeof descriptionFileSchema>;

function trimString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = fixDoubleEscapedString(value).text.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const PR_TYPE_ALIASES: Record<string, v.InferOutput<typeof descriptionPrTypeSchema>> = {
  bug_fix: "Bug fix",
  bugfix: "Bug fix",
  "bug fix": "Bug fix",
  tests: "Tests",
  test: "Tests",
  enhancement: "Enhancement",
  documentation: "Documentation",
  docs: "Documentation",
  other: "Other",
};

function coercePrTypes(
  value: unknown,
): v.InferOutput<typeof descriptionPrTypeSchema>[] | undefined {
  const raw = Array.isArray(value)
    ? value.flatMap((item) => {
        const s = trimString(item);
        return s ? [s] : [];
      })
    : trimString(value)
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean);
  if (!raw?.length) return undefined;
  const mapped = raw.flatMap((item) => {
    const key = item.toLowerCase().replace(/\s+/g, " ");
    const alias = PR_TYPE_ALIASES[key.replace(/ /g, "_")] ?? PR_TYPE_ALIASES[key];
    if (alias) return [alias];
    const match = v.safeParse(descriptionPrTypeSchema, item);
    return match.success ? [match.output] : [];
  });
  return mapped.length > 0 ? [...new Set(mapped)] : undefined;
}

export function coerceDescriptionPayloadInput(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  let source = raw;
  for (const key of ["description", "describe", "payload", "result"]) {
    const nested = raw[key];
    if (isRecord(nested)) {
      source = nested;
      break;
    }
  }
  const coerced: Record<string, unknown> = { ...source };
  if (coerced.pr_files != null && coerced.prFiles == null) coerced.prFiles = coerced.pr_files;
  const title = trimString(coerced.title);
  if (title) coerced.title = title;
  const description = trimString(coerced.description);
  if (description) coerced.description = description;
  const types = coercePrTypes(coerced.type);
  if (types) coerced.type = types;
  if (Array.isArray(coerced.visuals)) {
    const visuals = coerced.visuals.flatMap((item) => {
      if (!isRecord(item)) return [];
      const kind = trimString(item.kind);
      const content = trimString(item.content);
      if (!kind || !content) return [];
      const match = v.safeParse(descriptionVisualKindSchema, kind);
      if (!match.success) return [];
      const langRaw = trimString(item.language);
      const lang = langRaw ? v.safeParse(descriptionVisualLanguageSchema, langRaw) : null;
      return [{ kind: match.output, content, ...(lang?.success ? { language: lang.output } : {}) }];
    });
    if (visuals.length > 0) coerced.visuals = visuals;
  }
  if (Array.isArray(coerced.prFiles)) {
    const files = coerced.prFiles.flatMap((item) => {
      if (!isRecord(item)) return [];
      const filename = trimString(item.filename ?? item.file);
      const changesTitle = trimString(item.changesTitle ?? item.changes_title ?? item.reason);
      if (!filename || !changesTitle) return [];
      const changesSummary = trimString(item.changesSummary ?? item.changes_summary);
      const label = trimString(item.label);
      return [
        {
          filename,
          changesTitle,
          ...(changesSummary ? { changesSummary } : {}),
          ...(label ? { label } : {}),
        },
      ];
    });
    if (files.length > 0) coerced.prFiles = files;
  }
  return coerced;
}

const CONVENTIONAL_TYPE_PREFIX =
  /^(?:feat|fix|docs|chore|refactor|test|perf|style|ci|build|revert)(?:\([^)]+\))?!?:\s+/i;

export function enforceDescriptionTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed.length === 0) return trimmed;
  let normalized = trimmed.replace(CONVENTIONAL_TYPE_PREFIX, "").replace(/\.+$/, "").trim();
  if (normalized.length === 0) normalized = trimmed.replace(/\.+$/, "").trim();
  normalized = normalized.charAt(0).toUpperCase() + normalized.slice(1);
  if (normalized.length <= DESCRIPTION_TITLE_MAX_LENGTH) return normalized;
  const truncated = normalized.slice(0, DESCRIPTION_TITLE_MAX_LENGTH);
  const lastSpace = truncated.lastIndexOf(" ");
  return (
    lastSpace > DESCRIPTION_TITLE_MAX_LENGTH * 0.5 ? truncated.slice(0, lastSpace) : truncated
  ).trim();
}

export type DescriptionMapMode = "omit" | "read_first";
export type DescriptionBodyScale = "S" | "M" | "L";
export type DescriptionTechnicalDepth = "what_why" | "what_why_risk" | "what_why_how";

export type DescriptionSizeInput = {
  readonly fileCount: number;
  readonly totalChanges: number;
  readonly truncated: boolean;
};

export type DescriptionWritingPolicy = {
  readonly mapMode: DescriptionMapMode;
  readonly bodyScale: DescriptionBodyScale;
  readonly bulletMin: number;
  readonly bulletMax: number;
  readonly maxWordsPerBullet: number;
  readonly technicalDepth: DescriptionTechnicalDepth;
};

const BODY_SCALE_SPEC: Record<
  DescriptionBodyScale,
  Omit<DescriptionWritingPolicy, "mapMode" | "bodyScale">
> = {
  S: {
    bulletMin: DESCRIPTION_BODY_S_BULLET_MIN,
    bulletMax: DESCRIPTION_BODY_S_BULLET_MAX,
    maxWordsPerBullet: DESCRIPTION_BODY_S_MAX_WORDS_PER_BULLET,
    technicalDepth: "what_why",
  },
  M: {
    bulletMin: DESCRIPTION_BODY_M_BULLET_MIN,
    bulletMax: DESCRIPTION_BODY_M_BULLET_MAX,
    maxWordsPerBullet: DESCRIPTION_BODY_M_MAX_WORDS_PER_BULLET,
    technicalDepth: "what_why_risk",
  },
  L: {
    bulletMin: DESCRIPTION_BODY_L_BULLET_MIN,
    bulletMax: DESCRIPTION_BODY_L_BULLET_MAX,
    maxWordsPerBullet: DESCRIPTION_BODY_L_MAX_WORDS_PER_BULLET,
    technicalDepth: "what_why_how",
  },
};

export function resolveDescriptionBodyScale(input: DescriptionSizeInput): DescriptionBodyScale {
  if (input.truncated) return "L";
  if (
    input.fileCount <= DESCRIPTION_MAP_OMIT_MAX_FILES &&
    input.totalChanges < DESCRIPTION_MAP_OMIT_MAX_LINE_CHANGES
  ) {
    return "S";
  }
  if (
    input.fileCount <= DESCRIPTION_BODY_M_MAX_FILES &&
    input.totalChanges < DESCRIPTION_BODY_M_MAX_LINE_CHANGES
  ) {
    return "M";
  }
  return "L";
}

export function resolveDescriptionWritingPolicy(
  input: DescriptionSizeInput,
): DescriptionWritingPolicy {
  const bodyScale = resolveDescriptionBodyScale(input);
  return {
    mapMode: bodyScale === "S" ? "omit" : "read_first",
    bodyScale,
    ...BODY_SCALE_SPEC[bodyScale],
  };
}

export function enforceDescriptionMapPayload(
  payload: DescriptionPayload,
  mode: DescriptionMapMode,
  opts: { readonly maxEntries?: number; readonly knownPaths?: ReadonlySet<string> } = {},
): { payload: DescriptionPayload; strippedCount: number; cappedFrom?: number } {
  const maxEntries = opts.maxEntries ?? DESCRIPTION_MAP_MAX_ENTRIES;
  if (mode === "omit") {
    const strippedCount = payload.prFiles?.length ?? 0;
    if (strippedCount === 0) return { payload, strippedCount: 0 };
    const { prFiles: _removed, ...rest } = payload;
    return { payload: rest, strippedCount };
  }
  let files = payload.prFiles ?? [];
  if (opts.knownPaths && opts.knownPaths.size > 0) {
    files = files.filter((file) => opts.knownPaths?.has(file.filename));
  }
  const cappedFrom = files.length > maxEntries ? files.length : undefined;
  if (files.length > maxEntries) files = files.slice(0, maxEntries);
  if (files.length === 0) {
    const { prFiles: _removed, ...rest } = payload;
    return { payload: rest, strippedCount: 0, cappedFrom };
  }
  return { payload: { ...payload, prFiles: files }, strippedCount: 0, cappedFrom };
}
