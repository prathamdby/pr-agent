import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import * as v from "valibot";
import {
  createProvider,
  envApiKeyAuth,
  InMemoryCredentialStore,
  type Api,
  type KnownApi,
  type Model,
  type MutableModels,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { azureOpenAIResponsesApi } from "@earendil-works/pi-ai/api/azure-openai-responses.lazy";
import { bedrockConverseStreamApi } from "@earendil-works/pi-ai/api/bedrock-converse-stream.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { googleVertexApi } from "@earendil-works/pi-ai/api/google-vertex.lazy";
import { mistralConversationsApi } from "@earendil-works/pi-ai/api/mistral-conversations.lazy";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { piMessagesApi } from "@earendil-works/pi-ai/api/pi-messages.lazy";
import {
  builtinModels,
  getBuiltinModels,
  getBuiltinProviders,
} from "@earendil-works/pi-ai/providers/all";
import { AppError, isAppError } from "../../errors/appError.ts";
import {
  MAX_MODELS_CATALOG_CACHE_ENTRIES,
  MAX_SESSION_MODELS_CACHE_ENTRIES,
  MODELS_JSON_FILENAME,
  SEALED_MODELS_JSON_PATH,
  checkOperatorEndpointUrl,
  defaultModelsJsonCandidatePath,
  resolveModelsJsonPath,
  type Config,
  type ResolveModelsJsonPathOptions,
} from "../../settings/index.ts";
import { processSecretRegistry } from "../../security/secretRegistry.ts";

export {
  MODELS_JSON_FILENAME,
  SEALED_MODELS_JSON_PATH,
  defaultModelsJsonCandidatePath,
  resolveModelsJsonPath,
  type ResolveModelsJsonPathOptions,
};

const ENV_BRACED_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const ENV_BARE_RE = /^\$([A-Za-z_][A-Za-z0-9_]*)$/;
const ALLOWED_PROVIDER_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:_API_KEY|_TOKEN|_KEY)$/;
const FORBIDDEN_PROVIDER_ENV_VARS: Record<string, true> = {
  GITHUB_APP_PRIVATE_KEY: true,
  WEBHOOK_SECRET: true,
  DATABASE_URL: true,
  POSTGRES_PASSWORD: true,
  POSTGRES_USER: true,
  POSTGRES_DB: true,
  GITHUB_APP_ID: true,
  POSTHOG_PROJECT_TOKEN: true,
  AWS_SECRET_ACCESS_KEY: true,
  AWS_SESSION_TOKEN: true,
};

const RESERVED_BUILTIN_PROVIDER_IDS: ReadonlySet<string> = new Set([
  ...getBuiltinProviders().map((id) => id.toLowerCase()),
  "openai",
  "anthropic",
  "google",
  "google-vertex",
  "azure-openai",
  "amazon-bedrock",
  "mistral",
]);

export function isAllowedProviderEnvVar(name: string): boolean {
  const upper = name.toUpperCase();
  if (Object.hasOwn(FORBIDDEN_PROVIDER_ENV_VARS, upper)) return false;
  return ALLOWED_PROVIDER_ENV_RE.test(upper);
}

export function expandEnvTemplate(value: string): string {
  const name = ENV_BRACED_RE.exec(value)?.[1] ?? ENV_BARE_RE.exec(value)?.[1];
  if (!name) return value;
  if (!isAllowedProviderEnvVar(name)) {
    throw new AppError({
      domain: "settings",
      kind: "models_json_load_error",
      message: `Invalid models.json: environment variable "${name}" is not allowed in apiKey expansion`,
      context: { reason: "disallowed_env_var", envVar: name },
    });
  }
  return process.env[name] ?? "";
}

const nonEmptyStr = v.pipe(
  v.string(),
  v.check((s) => s.trim().length > 0, "must be a non-empty string"),
);
const finitePos = v.pipe(v.number(), v.finite(), v.gtValue(0));
const finiteNonNeg = v.pipe(v.number(), v.finite(), v.minValue(0));

const chatTemplateVarSchema = v.strictObject({
  $var: v.picklist(["thinking.enabled", "thinking.effort", "thinking.budget"]),
  omitWhenOff: v.optional(v.boolean()),
});
const chatTemplateValueSchema = v.union([
  v.string(),
  v.number(),
  v.boolean(),
  v.null(),
  chatTemplateVarSchema,
]);
const compatSchema = v.strictObject({
  supportsStore: v.optional(v.boolean()),
  supportsDeveloperRole: v.optional(v.boolean()),
  supportsReasoningEffort: v.optional(v.boolean()),
  supportsUsageInStreaming: v.optional(v.boolean()),
  supportsStrictMode: v.optional(v.boolean()),
  supportsOpenAIGrammarTools: v.optional(v.boolean()),
  forceAdaptiveThinking: v.optional(v.boolean()),
  supportsTemperature: v.optional(v.boolean()),
  supportsStrictTools: v.optional(v.boolean()),
  supportsMidConvoEffort: v.optional(v.boolean()),
  supportsMidConvoSystemMessages: v.optional(v.boolean()),
  supportsMidConvoToolAdditions: v.optional(v.boolean()),
  supportsMidConvoToolChanges: v.optional(v.boolean()),
  sendSessionAffinityHeaders: v.optional(v.boolean()),
  sessionAffinityFormat: v.optional(v.picklist(["openai", "openai-nosession", "openrouter"])),
  maxTokensField: v.optional(v.picklist(["max_completion_tokens", "max_tokens"])),
  requiresToolResultName: v.optional(v.boolean()),
  requiresAssistantAfterToolResult: v.optional(v.boolean()),
  requiresNonNullAssistantContent: v.optional(v.boolean()),
  requiresThinkingAsText: v.optional(v.boolean()),
  requiresReasoningContentOnAssistantMessages: v.optional(v.boolean()),
  thinkingFormat: v.optional(
    v.picklist([
      "openai",
      "openrouter",
      "deepseek",
      "together",
      "baseten",
      "zai",
      "qwen",
      "chat-template",
      "qwen-chat-template",
      "string-thinking",
    ]),
  ),
  chatTemplateKwargs: v.optional(v.record(v.string(), chatTemplateValueSchema)),
  chatTemplateArgs: v.optional(v.record(v.string(), chatTemplateValueSchema)),
  thinkingTokenBudgetField: v.optional(
    v.picklist(["thinking_token_budget", "thinking_budget", "thinking_budget_tokens"]),
  ),
  supportsThinkingTokenBudget: v.optional(v.boolean()),
  supportsLongCacheRetention: v.optional(v.boolean()),
  cacheControlFormat: v.optional(v.literal("anthropic")),
});

const thinkingLevelEntry = v.union([v.null(), nonEmptyStr]);
const thinkingLevelMapSchema = v.strictObject({
  off: v.optional(thinkingLevelEntry),
  minimal: v.optional(thinkingLevelEntry),
  low: v.optional(thinkingLevelEntry),
  medium: v.optional(thinkingLevelEntry),
  high: v.optional(thinkingLevelEntry),
  xhigh: v.optional(thinkingLevelEntry),
  max: v.optional(thinkingLevelEntry),
});

const costSchema = v.strictObject({
  input: v.optional(finiteNonNeg, 0),
  output: v.optional(finiteNonNeg, 0),
  cacheRead: v.optional(finiteNonNeg, 0),
  cacheWrite: v.optional(finiteNonNeg, 0),
});

const modelSchema = v.strictObject({
  id: nonEmptyStr,
  name: v.optional(nonEmptyStr),
  reasoning: v.optional(v.boolean(), false),
  input: v.optional(v.pipe(v.array(v.picklist(["text", "image"])), v.minLength(1)), ["text"]),
  contextWindow: v.optional(finitePos, 128_000),
  maxTokens: v.optional(finitePos, 16_384),
  cost: v.optional(costSchema, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
  compat: v.optional(compatSchema),
  thinkingLevelMap: v.optional(thinkingLevelMapSchema),
});

const providerSchema = v.strictObject({
  name: v.optional(nonEmptyStr),
  baseUrl: nonEmptyStr,
  api: nonEmptyStr,
  apiKey: nonEmptyStr,
  authHeader: v.optional(v.boolean()),
  compat: v.optional(compatSchema),
  headers: v.optional(v.record(v.string(), v.string())),
  models: v.pipe(v.array(modelSchema), v.minLength(1)),
});

const catalogSchema = v.strictObject({
  providers: v.record(nonEmptyStr, providerSchema),
});

export type ModelsJsonCompat = v.InferOutput<typeof compatSchema>;
export type ModelsJsonThinkingLevelMap = Readonly<Record<string, string | null>>;
export type ModelsJsonCost = v.InferOutput<typeof costSchema>;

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

function invalidSchema(detail: string): AppError {
  return new AppError({
    domain: "settings",
    kind: "models_json_load_error",
    message: `Invalid models.json schema: ${detail}`,
  });
}

type ValidatedCatalog = v.InferOutput<typeof catalogSchema>;

const parsedCatalogCache = new Map<
  string,
  { readonly rawText: string; readonly validated: ValidatedCatalog }
>();

function setBoundedCacheEntry<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function validateModelsJsonText(text: string): ValidatedCatalog {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw invalidSchema("file is not valid JSON");
  }
  const parsed = v.safeParse(catalogSchema, raw);
  if (!parsed.success) {
    const issue = parsed.issues[0];
    const path = issue.path?.map((p) => String(p.key)).join(".") || "root";
    throw invalidSchema(`${path}: ${issue.message}`);
  }
  return parsed.output;
}

function assertNotBuiltinProviderShadow(providerId: string): void {
  if (RESERVED_BUILTIN_PROVIDER_IDS.has(providerId.toLowerCase())) {
    throw new AppError({
      domain: "settings",
      kind: "models_json_load_error",
      message: `Invalid models.json: provider "${providerId}" cannot shadow a built-in provider`,
      context: { reason: "builtin_shadow_forbidden", providerId },
    });
  }
}

function materializeCatalog(validated: ValidatedCatalog): ModelsJsonCatalog {
  const providers: Record<string, ModelsJsonProvider> = {};
  for (const [id, p] of Object.entries(validated.providers)) {
    assertNotBuiltinProviderShadow(id);
    const checkedUrl = checkOperatorEndpointUrl(p.baseUrl, `providers.${id}.baseUrl`);
    if (!checkedUrl.ok) {
      throw new AppError({
        domain: "settings",
        kind: "models_json_load_error",
        message: checkedUrl.message,
        context: { reason: checkedUrl.reason, ...checkedUrl.detail },
      });
    }
    const validatedBaseUrl = checkedUrl.url;
    const apiKey = expandEnvTemplate(p.apiKey);
    processSecretRegistry.register(apiKey);
    if (p.headers !== undefined) {
      processSecretRegistry.registerMany(Object.values(p.headers));
    }
    providers[id] = {
      ...(p.name !== undefined ? { name: p.name } : {}),
      baseUrl: validatedBaseUrl,
      api: p.api,
      apiKey,
      ...(p.authHeader !== undefined ? { authHeader: p.authHeader } : {}),
      ...(p.compat !== undefined ? { compat: p.compat } : {}),
      ...(p.headers !== undefined ? { headers: p.headers } : {}),
      models: p.models.map((m) => {
        const thinkingMap: Record<string, string | null> | undefined = m.thinkingLevelMap
          ? { ...m.thinkingLevelMap }
          : undefined;
        return {
          id: m.id,
          name: m.name ?? m.id,
          reasoning: m.reasoning,
          input: m.input,
          contextWindow: m.contextWindow,
          maxTokens: m.maxTokens,
          cost: m.cost,
          ...(m.compat !== undefined ? { compat: m.compat } : {}),
          ...(thinkingMap !== undefined ? { thinkingLevelMap: thinkingMap } : {}),
        };
      }),
    };
  }
  return { providers };
}

export function parseModelsJsonCatalog(text: string): ModelsJsonCatalog {
  return materializeCatalog(validateModelsJsonText(text));
}

async function readAndValidateCatalog(
  path: string,
): Promise<{ readonly rawText: string; readonly catalog: ModelsJsonCatalog }> {
  try {
    const rawText = await readFile(path, "utf8");
    const cached = parsedCatalogCache.get(path);
    if (cached && cached.rawText === rawText) {
      setBoundedCacheEntry(parsedCatalogCache, path, cached, MAX_MODELS_CATALOG_CACHE_ENTRIES);
      return { rawText, catalog: materializeCatalog(cached.validated) };
    }
    const validated = validateModelsJsonText(rawText);
    setBoundedCacheEntry(
      parsedCatalogCache,
      path,
      { rawText, validated },
      MAX_MODELS_CATALOG_CACHE_ENTRIES,
    );
    return { rawText, catalog: materializeCatalog(validated) };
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

export async function loadModelsJsonCatalog(path: string): Promise<ModelsJsonCatalog> {
  return (await readAndValidateCatalog(path)).catalog;
}

const KNOWN_API_STREAMS: Record<KnownApi, () => ProviderStreams> = {
  "openai-responses": openAIResponsesApi,
  "openai-completions": openAICompletionsApi,
  "openai-codex-responses": openAICodexResponsesApi,
  "azure-openai-responses": azureOpenAIResponsesApi,
  "anthropic-messages": anthropicMessagesApi,
  "google-generative-ai": googleGenerativeAIApi,
  "google-vertex": googleVertexApi,
  "mistral-conversations": mistralConversationsApi,
  "bedrock-converse-stream": bedrockConverseStreamApi,
  "pi-messages": piMessagesApi,
};

function streamsForApi(api: string): ProviderStreams {
  if (!Object.hasOwn(KNOWN_API_STREAMS, api)) {
    throw invalidSchema(`unknown provider api: ${api}`);
  }
  return KNOWN_API_STREAMS[api as KnownApi]();
}

function toPiModel(
  providerId: string,
  baseUrl: string,
  api: string,
  entry: ModelsJsonModel,
  providerCompat: ModelsJsonCompat | undefined,
): Model<Api> {
  const compat =
    providerCompat || entry.compat ? { ...providerCompat, ...entry.compat } : undefined;
  return {
    id: entry.id,
    name: entry.name,
    api,
    provider: providerId,
    baseUrl,
    reasoning: entry.reasoning,
    input: [...entry.input],
    cost: { ...entry.cost },
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    ...(compat ? { compat } : {}),
    ...(entry.thinkingLevelMap ? { thinkingLevelMap: { ...entry.thinkingLevelMap } } : {}),
  };
}

function catalogApiKeyAuth(
  providerId: string,
  catalogKey: string,
  authHeader: boolean | undefined,
  headers: Readonly<Record<string, string>> | undefined,
) {
  const fallback = envApiKeyAuth(`${providerId} API key`, [
    `${providerId.toUpperCase().replaceAll("-", "_")}_API_KEY`,
  ]);
  return {
    name: `${providerId} API key`,
    resolve: async (input: Parameters<typeof fallback.resolve>[0]) => {
      const stored = await fallback.resolve(input);
      const key = stored?.auth.apiKey || catalogKey || undefined;
      if (!key) return undefined;
      const merged = { ...headers };
      if (authHeader) merged.Authorization = `Bearer ${key}`;
      return {
        auth: {
          apiKey: key,
          ...(Object.keys(merged).length > 0 ? { headers: merged } : {}),
        },
        source: stored?.source ?? "models.json",
      };
    },
  };
}

async function applyCatalogOverlay(
  catalog: ModelsJsonCatalog | null,
  credentials: InMemoryCredentialStore,
): Promise<MutableModels> {
  const models = builtinModels({ credentials });
  if (!catalog) return models;
  for (const [id, provider] of Object.entries(catalog.providers)) {
    if (provider.apiKey.length > 0) {
      await credentials.modify(id, async () => ({ type: "api_key", key: provider.apiKey }));
    }
    models.setProvider(
      createProvider({
        id,
        name: provider.name ?? id,
        baseUrl: provider.baseUrl,
        headers: provider.headers ? { ...provider.headers } : undefined,
        auth: {
          apiKey: catalogApiKeyAuth(id, provider.apiKey, provider.authHeader, provider.headers),
        },
        models: provider.models.map((entry) =>
          toPiModel(id, provider.baseUrl, provider.api, entry, provider.compat),
        ),
        api: streamsForApi(provider.api),
      }),
    );
  }
  return models;
}

export async function overlayCatalog(
  catalogPath: string | null,
  credentials: InMemoryCredentialStore,
): Promise<MutableModels> {
  const catalog = catalogPath ? await loadModelsJsonCatalog(catalogPath) : null;
  return applyCatalogOverlay(catalog, credentials);
}

export type SessionModels = {
  readonly models: MutableModels;
  readonly credentials: InMemoryCredentialStore;
};

const sessionModelsCache = new Map<string, SessionModels>();

export function sessionModelsCacheKey(
  catalogPath: string | null,
  rawText: string | null,
  catalog: ModelsJsonCatalog | null,
  providerKeys: Config["models"]["providerKeys"],
): string {
  const catalogKeys = catalog
    ? Object.entries(catalog.providers)
        .map(([id, p]) => [id, p.apiKey] as const)
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    : [];
  const configKeys = Object.entries(providerKeys)
    .map(([provider, key]) => [provider, key.trim()] as const)
    .filter(([, key]) => key.length > 0)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([catalogPath ?? "", rawText ?? "", catalogKeys, configKeys]))
    .digest("hex");
}

export async function createSessionModels(cfg: Config): Promise<SessionModels> {
  const loaded = cfg.models.jsonPath ? await readAndValidateCatalog(cfg.models.jsonPath) : null;
  const cacheKey = sessionModelsCacheKey(
    cfg.models.jsonPath,
    loaded?.rawText ?? null,
    loaded?.catalog ?? null,
    cfg.models.providerKeys,
  );
  const cached = sessionModelsCache.get(cacheKey);
  if (cached) {
    setBoundedCacheEntry(sessionModelsCache, cacheKey, cached, MAX_SESSION_MODELS_CACHE_ENTRIES);
    return cached;
  }
  const credentials = new InMemoryCredentialStore();
  const models = await applyCatalogOverlay(loaded?.catalog ?? null, credentials);
  for (const [provider, key] of Object.entries(cfg.models.providerKeys)) {
    if (key.trim()) {
      await credentials.modify(provider, async () => ({ type: "api_key", key: key.trim() }));
    }
  }
  const created: SessionModels = { models, credentials };
  setBoundedCacheEntry(sessionModelsCache, cacheKey, created, MAX_SESSION_MODELS_CACHE_ENTRIES);
  return created;
}

export async function assertPiModelSelection(options: {
  readonly modelsJsonPath: string | null;
  readonly piProvider: string;
  readonly piModel: string;
  readonly catalogCandidatePath?: string;
}): Promise<string> {
  const { modelsJsonPath, piProvider, piModel } = options;
  if (!modelsJsonPath) {
    const providers: readonly string[] = getBuiltinProviders();
    if (!providers.includes(piProvider)) {
      const lookedFor = options.catalogCandidatePath ?? defaultModelsJsonCandidatePath();
      throw new AppError({
        domain: "settings",
        kind: "models_json_unknown_provider_no_catalog",
        message: `PI_PROVIDER "${piProvider}" is unknown and no models.json catalog was loaded (looked for ${lookedFor}). Mount ${SEALED_MODELS_JSON_PATH} read-only or set MODELS_JSON_PATH. Built-ins: ${providers.slice(0, 12).join(", ")}…`,
        context: { piProvider, lookedFor, providers: providers.slice(0, 12) },
      });
    }
    const provider = getBuiltinProviders().find((candidate) => candidate === piProvider);
    const models: readonly Model<Api>[] = provider === undefined ? [] : getBuiltinModels(provider);
    const api = models.find((c) => c.id === piModel)?.api ?? models[0]?.api;
    if (api) return api;
    throw new AppError({
      domain: "settings",
      kind: "models_json_unresolvable_api",
      message: `PI_PROVIDER "${piProvider}" has no resolvable API type`,
      context: { piProvider },
    });
  }

  try {
    const models = await overlayCatalog(modelsJsonPath, new InMemoryCredentialStore());
    const model = models.getModel(piProvider, piModel);
    if (!model) {
      throw new AppError({
        domain: "settings",
        kind: "models_json_model_not_found",
        message: `PI_PROVIDER/PI_MODEL "${piProvider}/${piModel}" not found in ${MODELS_JSON_FILENAME} or the built-in catalog`,
        context: { piProvider, piModel },
      });
    }
    return model.api;
  } catch (error) {
    if (isAppError(error)) throw error;
    throw new AppError({
      domain: "settings",
      kind: "models_json_load_error",
      message: "Invalid models.json schema",
      context: { modelsJsonPath },
      cause: error,
    });
  }
}
