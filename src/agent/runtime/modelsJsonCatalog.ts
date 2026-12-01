import { readFile, stat } from "node:fs/promises";
import { AppError } from "../../errors/appError.ts";
import { isPlainObject } from "../../util/typeGuards.ts";

const PROVIDER_KEYS = new Set([
  "name",
  "baseUrl",
  "api",
  "apiKey",
  "authHeader",
  "compat",
  "headers",
  "models",
]);

const MODEL_KEYS = new Set([
  "id",
  "name",
  "reasoning",
  "input",
  "contextWindow",
  "maxTokens",
  "cost",
  "compat",
  "thinkingLevelMap",
]);

const COST_KEYS = new Set(["input", "output", "cacheRead", "cacheWrite"]);

const COMPAT_FLAG_KEYS = [
  "supportsDeveloperRole",
  "supportsReasoningEffort",
  "forceAdaptiveThinking",
  "supportsTemperature",
  "supportsStrictTools",
  "supportsMidConvoEffort",
  "supportsMidConvoSystemMessages",
  "supportsMidConvoToolChanges",
] as const;

type CompatFlagKey = (typeof COMPAT_FLAG_KEYS)[number];

const COMPAT_KEYS: ReadonlySet<string> = new Set(COMPAT_FLAG_KEYS);

export type ModelsJsonCompat = { readonly [K in CompatFlagKey]?: boolean };

const THINKING_LEVEL_MAP_KEYS: ReadonlySet<string> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export type ModelsJsonThinkingLevelMap = Readonly<Record<string, string | null>>;

export type ModelsJsonCost = {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
};

export type ModelsJsonModel = {
  readonly id: string;
  readonly name: string;
  readonly reasoning: boolean;
  readonly input: ReadonlyArray<"text" | "image">;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly cost: ModelsJsonCost;
  readonly compat?: ModelsJsonCompat;
  readonly thinkingLevelMap?: ModelsJsonThinkingLevelMap;
};

export type ModelsJsonProvider = {
  readonly name?: string;
  readonly baseUrl: string;
  readonly api: string;
  readonly apiKey: string;
  readonly authHeader?: boolean;
  readonly compat?: ModelsJsonCompat;
  readonly headers?: Readonly<Record<string, string>>;
  readonly models: readonly ModelsJsonModel[];
};

export type ModelsJsonCatalog = {
  readonly providers: Readonly<Record<string, ModelsJsonProvider>>;
};

function invalidSchema(detail: string) {
  return ((pinnedReturn: AppError) => pinnedReturn)(
    new AppError({
      domain: "settings",
      kind: "models_json_load_error",
      message: `Invalid models.json schema: ${detail}`,
    }),
  );
}

function assertAllowedKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw invalidSchema(`unknown field ${label}.${key}`);
    }
  }
}

function asString(value: unknown, label: string) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalidSchema(`${label} must be a non-empty string`);
  }
  return ((pinnedReturn: string) => pinnedReturn)(value);
}

function asOptionalString(value: unknown, label: string) {
  if (value === undefined) return ((pinnedReturn: string | undefined) => pinnedReturn)(undefined);
  return ((pinnedReturn: string | undefined) => pinnedReturn)(asString(value, label));
}

function asBoolean(value: unknown, label: string) {
  if (typeof value !== "boolean") throw invalidSchema(`${label} must be a boolean`);
  return ((pinnedReturn: boolean) => pinnedReturn)(value);
}

function asFiniteNumber(
  value: unknown,
  label: string,
  reject: (value: number) => boolean,
  phrase: string,
) {
  if (typeof value !== "number" || !Number.isFinite(value) || reject(value)) {
    throw invalidSchema(`${label} ${phrase}`);
  }
  return ((pinnedReturn: number) => pinnedReturn)(value);
}

function asPositiveNumber(value: unknown, label: string) {
  return asFiniteNumber(value, label, (number) => number <= 0, "must be a positive number");
}

function asNonNegativeNumber(value: unknown, label: string) {
  return asFiniteNumber(value, label, (number) => number < 0, "must be a non-negative number");
}

const ENV_BRACED_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const ENV_BARE_RE = /^\$([A-Za-z_][A-Za-z0-9_]*)$/;

function envTemplateName(value: string) {
  return ENV_BRACED_RE.exec(value)?.[1] ?? ENV_BARE_RE.exec(value)?.[1];
}

export function expandEnvTemplate(value: string, referencedEnv?: Set<string>) {
  const name = envTemplateName(value);
  if (!name) return ((pinnedReturn: string) => pinnedReturn)(value);
  referencedEnv?.add(name);
  return ((pinnedReturn: string) => pinnedReturn)(process.env[name] ?? "");
}

function parseCompat(value: unknown, label: string) {
  if (value === undefined)
    return ((pinnedReturn: ModelsJsonCompat | undefined) => pinnedReturn)(undefined);
  if (!isPlainObject(value)) throw invalidSchema(`${label} must be an object`);
  assertAllowedKeys(value, COMPAT_KEYS, label);
  const compat: { [K in CompatFlagKey]?: boolean } = {};
  for (const key of COMPAT_FLAG_KEYS) {
    const flag = value[key];
    if (flag !== undefined) compat[key] = asBoolean(flag, `${label}.${key}`);
  }
  return ((pinnedReturn: ModelsJsonCompat | undefined) => pinnedReturn)(compat);
}

function parseThinkingLevelMap(value: unknown, label: string) {
  if (value === undefined)
    return ((pinnedReturn: ModelsJsonThinkingLevelMap | undefined) => pinnedReturn)(undefined);
  if (!isPlainObject(value)) throw invalidSchema(`${label} must be an object`);
  assertAllowedKeys(value, THINKING_LEVEL_MAP_KEYS, label);
  const map: Record<string, string | null> = {};
  for (const [level, mapped] of Object.entries(value)) {
    if (mapped !== null && (typeof mapped !== "string" || mapped.trim().length === 0)) {
      throw invalidSchema(`${label}.${level} must be a non-empty string or null`);
    }
    map[level] = mapped;
  }
  return ((pinnedReturn: ModelsJsonThinkingLevelMap | undefined) => pinnedReturn)(map);
}

function parseHeaders(value: unknown, label: string) {
  if (value === undefined)
    return ((pinnedReturn: Readonly<Record<string, string>> | undefined) => pinnedReturn)(
      undefined,
    );
  if (!isPlainObject(value)) throw invalidSchema(`${label} must be an object`);
  const headers: Record<string, string> = {};
  for (const [key, header] of Object.entries(value)) {
    if (typeof header !== "string") throw invalidSchema(`${label}.${key} must be a string`);
    headers[key] = header;
  }
  return ((pinnedReturn: Readonly<Record<string, string>> | undefined) => pinnedReturn)(headers);
}

function parseCost(value: unknown, label: string) {
  if (value === undefined) {
    return ((pinnedReturn: ModelsJsonCost) => pinnedReturn)({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  }
  if (!isPlainObject(value)) throw invalidSchema(`${label} must be an object`);
  assertAllowedKeys(value, COST_KEYS, label);
  return ((pinnedReturn: ModelsJsonCost) => pinnedReturn)({
    input: asNonNegativeNumber(value.input ?? 0, `${label}.input`),
    output: asNonNegativeNumber(value.output ?? 0, `${label}.output`),
    cacheRead: asNonNegativeNumber(value.cacheRead ?? 0, `${label}.cacheRead`),
    cacheWrite: asNonNegativeNumber(value.cacheWrite ?? 0, `${label}.cacheWrite`),
  });
}

function parseInput(value: unknown, label: string) {
  if (value === undefined)
    return ((pinnedReturn: ReadonlyArray<"text" | "image">) => pinnedReturn)(["text"]);
  if (!Array.isArray(value) || value.length === 0) {
    throw invalidSchema(`${label} must be a non-empty array`);
  }
  const input: Array<"text" | "image"> = [];
  for (const entry of value) {
    if (entry !== "text" && entry !== "image") {
      throw invalidSchema(`${label} entries must be "text" or "image"`);
    }
    input.push(entry);
  }
  return ((pinnedReturn: ReadonlyArray<"text" | "image">) => pinnedReturn)(input);
}

function parseModel(value: unknown, label: string) {
  if (!isPlainObject(value)) throw invalidSchema(`${label} must be an object`);
  assertAllowedKeys(value, MODEL_KEYS, label);
  const id = asString(value.id, `${label}.id`);
  const contextWindow =
    value.contextWindow === undefined
      ? 128_000
      : asPositiveNumber(value.contextWindow, `${label}.contextWindow`);
  const maxTokens =
    value.maxTokens === undefined
      ? 16_384
      : asPositiveNumber(value.maxTokens, `${label}.maxTokens`);
  return ((pinnedReturn: ModelsJsonModel) => pinnedReturn)({
    id,
    name: asOptionalString(value.name, `${label}.name`) ?? id,
    reasoning:
      value.reasoning === undefined ? false : asBoolean(value.reasoning, `${label}.reasoning`),
    input: parseInput(value.input, `${label}.input`),
    contextWindow,
    maxTokens,
    cost: parseCost(value.cost, `${label}.cost`),
    ...(value.compat !== undefined ? { compat: parseCompat(value.compat, `${label}.compat`) } : {}),
    ...(value.thinkingLevelMap !== undefined
      ? {
          thinkingLevelMap: parseThinkingLevelMap(
            value.thinkingLevelMap,
            `${label}.thinkingLevelMap`,
          ),
        }
      : {}),
  });
}

function parseProvider(value: unknown, label: string, referencedEnv?: Set<string>) {
  if (!isPlainObject(value)) throw invalidSchema(`${label} must be an object`);
  assertAllowedKeys(value, PROVIDER_KEYS, label);
  if (value.models === undefined || !Array.isArray(value.models) || value.models.length === 0) {
    throw invalidSchema(`${label}.models must be a non-empty array`);
  }
  return ((pinnedReturn: ModelsJsonProvider) => pinnedReturn)({
    ...(value.name !== undefined ? { name: asOptionalString(value.name, `${label}.name`) } : {}),
    baseUrl: asString(value.baseUrl, `${label}.baseUrl`),
    api: asString(value.api, `${label}.api`),
    apiKey: expandEnvTemplate(asString(value.apiKey, `${label}.apiKey`), referencedEnv),
    ...(value.authHeader !== undefined
      ? { authHeader: asBoolean(value.authHeader, `${label}.authHeader`) }
      : {}),
    ...(value.compat !== undefined ? { compat: parseCompat(value.compat, `${label}.compat`) } : {}),
    ...(value.headers !== undefined
      ? { headers: parseHeaders(value.headers, `${label}.headers`) }
      : {}),
    models: value.models.map((model, index) => parseModel(model, `${label}.models[${index}]`)),
  });
}

function parseModelsJsonCatalogInternal(text: string, referencedEnv?: Set<string>) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalidSchema("file is not valid JSON");
  }
  if (!isPlainObject(parsed)) throw invalidSchema("root must be an object");
  assertAllowedKeys(parsed, new Set(["providers"]), "root");
  if (!isPlainObject(parsed.providers)) throw invalidSchema("providers must be an object");
  const providers: Record<string, ModelsJsonProvider> = {};
  for (const [id, provider] of Object.entries(parsed.providers)) {
    if (id.trim().length === 0) throw invalidSchema("provider id must be non-empty");
    providers[id] = parseProvider(provider, `providers.${id}`, referencedEnv);
  }
  return ((pinnedReturn: ModelsJsonCatalog) => pinnedReturn)({ providers });
}

export function parseModelsJsonCatalog(text: string) {
  return ((pinnedReturn: ModelsJsonCatalog) => pinnedReturn)(parseModelsJsonCatalogInternal(text));
}

type CachedModelsJsonCatalog = {
  readonly mtimeMs: number;
  readonly size: number;
  readonly ino: number;
  readonly envSnapshot: readonly (readonly [string, string | undefined])[];
  readonly catalog: ModelsJsonCatalog;
};

const MODELS_JSON_CACHE_MAX_ENTRIES = 16;
const modelsJsonCatalogCache = new Map<string, CachedModelsJsonCatalog>();

export async function loadModelsJsonCatalog(path: string) {
  try {
    const fileStat = await stat(path);
    const cached = modelsJsonCatalogCache.get(path);
    if (
      cached &&
      cached.mtimeMs === fileStat.mtimeMs &&
      cached.size === fileStat.size &&
      cached.ino === fileStat.ino &&
      cached.envSnapshot.every(([name, val]) => process.env[name] === val)
    ) {
      return ((pinnedReturn: ModelsJsonCatalog | Promise<ModelsJsonCatalog>) => pinnedReturn)(
        cached.catalog,
      );
    }
    const referencedEnv = new Set<string>();
    const catalog = parseModelsJsonCatalogInternal(await readFile(path, "utf8"), referencedEnv);
    if (modelsJsonCatalogCache.size >= MODELS_JSON_CACHE_MAX_ENTRIES) {
      modelsJsonCatalogCache.clear();
    }
    modelsJsonCatalogCache.set(path, {
      mtimeMs: fileStat.mtimeMs,
      size: fileStat.size,
      ino: fileStat.ino,
      envSnapshot: [...referencedEnv].map((name) => [name, process.env[name]] as const),
      catalog,
    });
    return ((pinnedReturn: ModelsJsonCatalog | Promise<ModelsJsonCatalog>) => pinnedReturn)(
      catalog,
    );
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError({
      domain: "settings",
      kind: "models_json_load_error",
      message: "Invalid models.json schema",
      context: { modelsJsonPath: path },
      cause: error,
    });
  }
}
