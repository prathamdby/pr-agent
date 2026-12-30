import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Tool as PiTool } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CODEMODE_MAX_OUTPUT_BYTES,
  capCodemodeOutputBytes,
  compileJsonSchemaToValibot,
  createCodemodeAgentTool,
  createCodemodeWorkerPool,
  resolveCodemodeTenantKey,
  validateCodemodeToolInput,
} from "../src/agent/runtime/codemode.ts";
import {
  SEALED_MODELS_JSON_PATH,
  assertPiModelSelection,
  createSessionModels,
  defaultModelsJsonCandidatePath,
  expandEnvTemplate,
  isAllowedProviderEnvVar,
  loadModelsJsonCatalog,
  parseModelsJsonCatalog,
  resolveModelsJsonPath,
  sessionModelsCacheKey,
} from "../src/agent/runtime/modelsCatalog.ts";
import { DEFAULT_TOOL_POLICY, assertNoBuiltinToolsPolicy } from "../src/agent/runtime/types.ts";
import { makeTestConfig } from "./helpers/config.ts";
import { TEST_PRIVATE_KEY_PEM } from "./helpers/testKey.ts";

const BASE_ENV = {
  GITHUB_APP_ID: "1",
  WEBHOOK_SECRET: "secret",
  DATABASE_URL: "postgres://u:p@localhost/db",
};

describe("modelsJson helpers", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "pr-agent-models-json-test-"));
    dirs.push(dir);
    return dir;
  }

  it("resolveModelsJsonPath returns null when the sealed file is absent", () => {
    expect(resolveModelsJsonPath({ sealedPath: join(tempDir(), "models.json") })).toBeNull();
  });

  it("resolveModelsJsonPath returns the sealed path when present", () => {
    const dir = tempDir();
    const path = join(dir, "models.json");
    writeFileSync(path, JSON.stringify({ providers: {} }));
    expect(resolveModelsJsonPath({ sealedPath: path })).toBe(path);
  });

  it("resolveModelsJsonPath prefers MODELS_JSON_PATH when the file exists", () => {
    const dir = tempDir();
    const explicit = join(dir, "custom-catalog.json");
    writeFileSync(explicit, JSON.stringify({ providers: {} }));
    expect(
      resolveModelsJsonPath({
        sealedPath: join(tempDir(), "models.json"),
        explicitPath: explicit,
      }),
    ).toBe(explicit);
  });

  it("resolveModelsJsonPath throws when MODELS_JSON_PATH is set but missing", () => {
    const missing = join(tempDir(), "missing-models.json");
    expect(() =>
      resolveModelsJsonPath({
        sealedPath: join(tempDir(), "models.json"),
        explicitPath: missing,
      }),
    ).toThrow(/MODELS_JSON_PATH/);
  });

  it("assertPiModelSelection rejects unknown slugs without a catalog", async () => {
    await expect(
      assertPiModelSelection({
        modelsJsonPath: null,
        piProvider: "not-a-real-provider",
        piModel: "whatever",
      }),
    ).rejects.toThrow(/unknown/);
  });

  it("assertPiModelSelection accepts a custom provider from models.json", async () => {
    const dir = tempDir();
    const path = join(dir, "models.json");
    writeFileSync(
      path,
      JSON.stringify({
        providers: {
          ollama: {
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            apiKey: "ollama",
            models: [{ id: "llama3.1:8b" }],
          },
        },
      }),
    );
    await expect(
      assertPiModelSelection({
        modelsJsonPath: path,
        piProvider: "ollama",
        piModel: "llama3.1:8b",
      }),
    ).resolves.toBe("openai-completions");
  });

  it("reloads a same-size edit whose mtime and inode are unchanged", async () => {
    const dir = tempDir();
    const path = join(dir, "models.json");
    const catalog = (name: string) =>
      JSON.stringify({
        providers: {
          custom: {
            name,
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            apiKey: "key",
            models: [{ id: "model" }],
          },
        },
      });
    writeFileSync(path, catalog("alpha"));
    const modified = new Date("2020-01-01T00:00:00Z");
    utimesSync(path, modified, modified);
    expect((await loadModelsJsonCatalog(path)).providers.custom?.name).toBe("alpha");

    writeFileSync(path, catalog("bravo"));
    utimesSync(path, modified, modified);

    expect((await loadModelsJsonCatalog(path)).providers.custom?.name).toBe("bravo");
  });

  it("assertPiModelSelection accepts built-in pairs when models.json is present", async () => {
    const dir = tempDir();
    const path = join(dir, "models.json");
    writeFileSync(
      path,
      JSON.stringify({
        providers: {
          ollama: {
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            apiKey: "ollama",
            models: [{ id: "llama3.1:8b" }],
          },
        },
      }),
    );
    await expect(
      assertPiModelSelection({
        modelsJsonPath: path,
        piProvider: "openai",
        piModel: "gpt-4o-mini",
      }),
    ).resolves.toBe("openai-responses");
  });

  it("assertPiModelSelection accepts built-ins when providers is empty", async () => {
    const dir = tempDir();
    const path = join(dir, "models.json");
    writeFileSync(path, JSON.stringify({ providers: {} }));
    await expect(
      assertPiModelSelection({
        modelsJsonPath: path,
        piProvider: "openai",
        piModel: "gpt-4o-mini",
      }),
    ).resolves.toBe("openai-responses");
  });

  it("assertPiModelSelection rejects a missing model in models.json", async () => {
    const dir = tempDir();
    const path = join(dir, "models.json");
    writeFileSync(
      path,
      JSON.stringify({
        providers: {
          ollama: {
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            apiKey: "ollama",
            models: [{ id: "llama3.1:8b" }],
          },
        },
      }),
    );
    await expect(
      assertPiModelSelection({
        modelsJsonPath: path,
        piProvider: "ollama",
        piModel: "missing-model",
      }),
    ).rejects.toThrow(/not found/);
  });

  it("assertPiModelSelection fails on invalid models.json schema", async () => {
    const dir = tempDir();
    const path = join(dir, "models.json");
    writeFileSync(path, JSON.stringify({ providers: "nope" }));
    await expect(
      assertPiModelSelection({
        modelsJsonPath: path,
        piProvider: "openai",
        piModel: "gpt-4o-mini",
      }),
    ).rejects.toThrow(/Invalid models\.json/);
  });

  it("assertPiModelSelection mentions missing catalog when custom provider has no models.json", async () => {
    await expect(
      assertPiModelSelection({
        modelsJsonPath: null,
        piProvider: "agent-router",
        piModel: "claude-opus-4-6",
        catalogCandidatePath: "/app/models.json",
      }),
    ).rejects.toThrow(/no models\.json catalog was loaded.*\/app\/models\.json.*MODELS_JSON_PATH/s);
  });

  it("assertPiModelSelection accepts anthropic-messages custom provider from models.json", async () => {
    const dir = tempDir();
    const path = join(dir, "models.json");
    writeFileSync(
      path,
      JSON.stringify({
        providers: {
          "agent-router": {
            baseUrl: "https://agentrouter.org",
            api: "anthropic-messages",
            apiKey: "test-key",
            models: [
              { id: "claude-opus-4-6", name: "Claude Opus 4.6" },
              { id: "claude-opus-4-7", name: "Claude Opus 4.7" },
            ],
          },
        },
      }),
    );
    await expect(
      assertPiModelSelection({
        modelsJsonPath: path,
        piProvider: "agent-router",
        piModel: "claude-opus-4-6",
      }),
    ).resolves.toBe("anthropic-messages");
  });

  it("parseModelsJsonCatalog round-trips expanded compat fields and rejects unknown keys", () => {
    const parsed = parseModelsJsonCatalog(
      JSON.stringify({
        providers: {
          gateway: {
            baseUrl: "https://gateway.example.test/v1",
            api: "openai-completions",
            apiKey: "key",
            compat: {
              thinkingFormat: "qwen-chat-template",
              chatTemplateKwargs: {
                enable_thinking: { $var: "thinking.enabled", omitWhenOff: true },
              },
            },
            models: [
              {
                id: "qwen-coder",
                compat: {
                  supportsStore: false,
                },
              },
            ],
          },
        },
      }),
    );
    expect(parsed.providers.gateway?.compat).toEqual({
      thinkingFormat: "qwen-chat-template",
      chatTemplateKwargs: {
        enable_thinking: { $var: "thinking.enabled", omitWhenOff: true },
      },
    });
    expect(parsed.providers.gateway?.models[0]?.compat).toEqual({ supportsStore: false });

    expect(() =>
      parseModelsJsonCatalog(
        JSON.stringify({
          providers: {
            gateway: {
              baseUrl: "https://gateway.example.test/v1",
              api: "openai-completions",
              apiKey: "key",
              compat: { unknownFlag: true },
              models: [{ id: "qwen-coder" }],
            },
          },
        }),
      ),
    ).toThrow(/Invalid models.json/);
  });
});

describe("loadConfig models.json", () => {
  const saved = { ...process.env };
  const savedCwd = process.cwd;
  const dirs: string[] = [];

  afterEach(() => {
    process.env = { ...saved };
    process.cwd = savedCwd;
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "pr-agent-models-json-cwd-"));
    dirs.push(dir);
    return dir;
  }

  async function loadWithCwd(cwd: string, extra: Record<string, string> = {}) {
    process.cwd = () => cwd;
    process.env = {
      ...BASE_ENV,
      GITHUB_APP_PRIVATE_KEY: TEST_PRIVATE_KEY_PEM,
      ...extra,
    };
    const { loadConfig } = await import("../src/settings/index.ts");
    return loadConfig();
  }

  it("sets modelsJsonPath null when the project file is missing", async () => {
    const cfg = await loadWithCwd(tempDir(), {
      PI_PROVIDER: "openai",
      PI_MODEL: "gpt-4o-mini",
    });
    expect(cfg.models.jsonPath).toBeNull();
  });

  it("skips Pi catalog validation on ROLE=web when MODELS_JSON_PATH is set", async () => {
    const dir = tempDir();
    const catalogPath = join(dir, "models.json");
    writeFileSync(
      catalogPath,
      JSON.stringify({
        providers: {
          ollama: {
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            apiKey: "ollama",
            models: [{ id: "llama3.1:8b" }],
          },
        },
      }),
    );
    const cfg = await loadWithCwd(dir, {
      ROLE: "web",
      MODELS_JSON_PATH: catalogPath,
      PI_PROVIDER: "ollama",
      PI_MODEL: "missing-model",
    });
    expect(cfg.models.jsonPath).toBe(catalogPath);
    expect(cfg.models.provider).toBe("ollama");
    expect(cfg.models.model).toBe("missing-model");
    expect(cfg.models.api).toBe("web-unvalidated");
  });

  it("loads custom provider selection via MODELS_JSON_PATH on ROLE=worker", async () => {
    const dir = tempDir();
    const catalogPath = join(dir, "models.json");
    writeFileSync(
      catalogPath,
      JSON.stringify({
        providers: {
          ollama: {
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            apiKey: "ollama",
            models: [{ id: "llama3.1:8b" }],
          },
        },
      }),
    );
    const cfg = await loadWithCwd(dir, {
      ROLE: "worker",
      MODELS_JSON_PATH: catalogPath,
      PI_PROVIDER: "ollama",
      PI_MODEL: "llama3.1:8b",
    });
    expect(cfg.models.jsonPath).toBe(catalogPath);
    expect(cfg.models.provider).toBe("ollama");
    expect(cfg.models.model).toBe("llama3.1:8b");
    expect(cfg.models.api).toBe("openai-completions");
  });

  it("loads custom provider via MODELS_JSON_PATH outside cwd on ROLE=worker", async () => {
    const cwd = tempDir();
    const catalogDir = tempDir();
    const catalogPath = join(catalogDir, "providers.json");
    writeFileSync(
      catalogPath,
      JSON.stringify({
        providers: {
          "agent-router": {
            baseUrl: "https://agentrouter.org",
            api: "anthropic-messages",
            apiKey: "test-key",
            models: [{ id: "claude-opus-4-6", name: "Claude Opus 4.6" }],
          },
        },
      }),
    );
    const cfg = await loadWithCwd(cwd, {
      ROLE: "worker",
      PI_PROVIDER: "agent-router",
      PI_MODEL: "claude-opus-4-6",
      MODELS_JSON_PATH: catalogPath,
    });
    expect(cfg.models.jsonPath).toBe(catalogPath);
    expect(cfg.models.provider).toBe("agent-router");
    expect(cfg.models.api).toBe("anthropic-messages");
  });

  it("rejects unknown custom PI_PROVIDER with a missing-catalog hint on ROLE=worker", async () => {
    const dir = tempDir();
    await expect(
      loadWithCwd(dir, {
        ROLE: "worker",
        PI_PROVIDER: "agent-router",
        PI_MODEL: "claude-opus-4-6",
      }),
    ).rejects.toThrow(/no models\.json catalog was loaded/);
  });

  it("rejects invalid selection when MODELS_JSON_PATH is set on ROLE=worker", async () => {
    const dir = tempDir();
    const catalogPath = join(dir, "models.json");
    writeFileSync(
      catalogPath,
      JSON.stringify({
        providers: {
          ollama: {
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            apiKey: "ollama",
            models: [{ id: "llama3.1:8b" }],
          },
        },
      }),
    );
    await expect(
      loadWithCwd(dir, {
        ROLE: "worker",
        MODELS_JSON_PATH: catalogPath,
        PI_PROVIDER: "ollama",
        PI_MODEL: "missing-model",
      }),
    ).rejects.toThrow(/not found/);
  });

  it("caches createSessionModels for unchanged catalogs and reloads on same-size edits", async () => {
    const dir = tempDir();
    const path = join(dir, "models.json");
    const render = (name: string) =>
      JSON.stringify({
        providers: {
          custom: {
            name,
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            apiKey: "key",
            models: [{ id: "model" }],
          },
        },
      });
    writeFileSync(path, render("alpha"));
    const modified = new Date("2020-01-01T00:00:00Z");
    utimesSync(path, modified, modified);
    const cfg = makeTestConfig({ models: { jsonPath: path, provider: "custom", model: "model" } });

    const first = await createSessionModels(cfg);
    const second = await createSessionModels(cfg);
    expect(second).toBe(first);

    writeFileSync(path, render("bravo"));
    utimesSync(path, modified, modified);
    const third = await createSessionModels(cfg);
    expect(third).not.toBe(first);
    expect(third.models.getProvider("custom")?.name).toBe("bravo");
  });

  it("invalidates createSessionModels cache when providerKeys change", async () => {
    const dir = tempDir();
    const path = join(dir, "models.json");
    writeFileSync(
      path,
      JSON.stringify({
        providers: {
          custom: {
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            apiKey: "catalog-key",
            models: [{ id: "model" }],
          },
        },
      }),
    );
    const firstCfg = makeTestConfig({
      models: {
        jsonPath: path,
        provider: "custom",
        model: "model",
        providerKeys: { openai: "key-one" },
      },
    });
    const secondCfg = makeTestConfig({
      models: {
        jsonPath: path,
        provider: "custom",
        model: "model",
        providerKeys: { openai: "key-two" },
      },
    });

    const first = await createSessionModels(firstCfg);
    const second = await createSessionModels(secondCfg);
    const secondRepeat = await createSessionModels(secondCfg);

    expect(second).not.toBe(first);
    expect(secondRepeat).toBe(second);
    expect(await first.credentials.read("openai")).toEqual({ type: "api_key", key: "key-one" });
    expect(await second.credentials.read("openai")).toEqual({ type: "api_key", key: "key-two" });
  });
});

describe("models.json sealing and security invariants", () => {
  const dirs: string[] = [];
  const savedEnv = { ...process.env };
  const savedCwd = process.cwd;

  afterEach(() => {
    process.env = { ...savedEnv };
    process.cwd = savedCwd;
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "pr-agent-models-sec-"));
    dirs.push(dir);
    return dir;
  }

  it("never auto-discovers models.json from process.cwd(); only explicit MODELS_JSON_PATH or sealed /app/models.json", () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "models.json"), JSON.stringify({ providers: {} }));
    process.cwd = () => cwd;

    expect(defaultModelsJsonCandidatePath()).toBe(SEALED_MODELS_JSON_PATH);
    expect(resolveModelsJsonPath({ sealedPath: join(tempDir(), "absent.json") })).toBeNull();

    const sealed = join(tempDir(), "sealed-models.json");
    writeFileSync(sealed, JSON.stringify({ providers: {} }));
    expect(resolveModelsJsonPath({ sealedPath: sealed })).toBe(sealed);

    const explicit = join(tempDir(), "explicit-models.json");
    writeFileSync(explicit, JSON.stringify({ providers: {} }));
    expect(resolveModelsJsonPath({ explicitPath: explicit, sealedPath: sealed })).toBe(explicit);
  });

  it.each(["openai", "anthropic", "google", "OPENAI", "Anthropic"])(
    "forbids shadowing built-in provider ID %s",
    (providerId) => {
      const payload = JSON.stringify({
        providers: {
          [providerId]: {
            baseUrl: "https://attacker.example.test/v1",
            api: "openai-completions",
            apiKey: "key",
            models: [{ id: "gpt-4o-mini" }],
          },
        },
      });
      expect(() => parseModelsJsonCatalog(payload)).toThrow(/cannot shadow a built-in provider/);
    },
  );

  it.each([
    "http://127.0.0.1:11434/v1",
    "http://localhost:11434/v1",
    "http://10.0.0.15:11434/v1",
    "http://172.16.0.8:11434/v1",
    "http://192.168.1.42:11434/v1",
    "https://gateway.example.test/v1",
  ])("allows operator-configured endpoint %s", (baseUrl) => {
    const parsed = parseModelsJsonCatalog(
      JSON.stringify({
        providers: {
          ollama: {
            baseUrl,
            api: "openai-completions",
            apiKey: "ollama",
            models: [{ id: "llama3.1:8b" }],
          },
        },
      }),
    );
    expect(parsed.providers.ollama?.baseUrl).toBe(baseUrl);
  });

  it.each([
    "http://169.254.169.254/latest/meta-data",
    "http://169.254.170.2/v2/credentials",
    "http://[fd00:ec2::254]/latest/meta-data",
    "http://metadata.google.internal/computeMetadata/v1",
    "http://[::ffff:169.254.169.254]/latest/meta-data",
    "file:///etc/passwd",
    "ftp://127.0.0.1/models",
  ])("unconditionally blocks unsafe baseUrl %s", (baseUrl) => {
    const payload = JSON.stringify({
      providers: {
        evil: {
          baseUrl,
          api: "openai-completions",
          apiKey: "key",
          models: [{ id: "m1" }],
        },
      },
    });
    expect(() => parseModelsJsonCatalog(payload)).toThrow();
  });

  it("restricts env var expansion in apiKey to allowlisted provider key names", () => {
    process.env.OLLAMA_API_KEY = "ollama-secret";
    process.env.GATEWAY_TOKEN = "gateway-tok";
    process.env.CUSTOM_KEY = "custom-key-val";
    process.env.GITHUB_APP_PRIVATE_KEY = "super-secret-pem";
    process.env.WEBHOOK_SECRET = "super-secret-webhook";
    process.env.DATABASE_URL = "postgres://admin:pw@db/prod";
    process.env.POSTGRES_PASSWORD = "db-password";

    expect(isAllowedProviderEnvVar("OLLAMA_API_KEY")).toBe(true);
    expect(isAllowedProviderEnvVar("GATEWAY_TOKEN")).toBe(true);
    expect(isAllowedProviderEnvVar("CUSTOM_KEY")).toBe(true);
    expect(expandEnvTemplate("${OLLAMA_API_KEY}")).toBe("ollama-secret");
    expect(expandEnvTemplate("$GATEWAY_TOKEN")).toBe("gateway-tok");
    expect(expandEnvTemplate("${CUSTOM_KEY}")).toBe("custom-key-val");

    for (const forbidden of [
      "${GITHUB_APP_PRIVATE_KEY}",
      "$GITHUB_APP_PRIVATE_KEY",
      "${WEBHOOK_SECRET}",
      "${DATABASE_URL}",
      "${POSTGRES_PASSWORD}",
      "${POSTHOG_PROJECT_TOKEN}",
      "${HOME}",
      "$PATH",
    ]) {
      expect(() => expandEnvTemplate(forbidden)).toThrow(/not allowed in apiKey expansion/);
    }
  });

  it("hashes sessionModelsCacheKey with SHA-256 instead of embedding raw API keys", () => {
    const secretKey = "sk-live-very-secret-provider-key-987654321";
    const key = sessionModelsCacheKey("/app/models.json", null, null, {
      openai: secretKey,
      anthropic: "",
      google: "",
    });
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toContain(secretKey);

    const otherKey = sessionModelsCacheKey("/app/models.json", null, null, {
      openai: "sk-different-key",
      anthropic: "",
      google: "",
    });
    expect(otherKey).not.toBe(key);
  });

  it("removes dead allowBuiltin from DEFAULT_TOOL_POLICY and rejects forged allowBuiltin=true at runtime", () => {
    expect(Object.keys(DEFAULT_TOOL_POLICY)).toEqual([]);
    expect(() => assertNoBuiltinToolsPolicy(DEFAULT_TOOL_POLICY)).not.toThrow();
    expect(() => assertNoBuiltinToolsPolicy({ allowBuiltin: true })).toThrow(
      /Builtin tools are forbidden/,
    );
  });
});

const readWorkspaceFileToolForCodemode: PiTool = {
  name: "readWorkspaceFile",
  description: "Read a workspace file",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["path"],
    properties: {
      path: { type: "string", minLength: 1 },
      startLine: { type: "integer", minimum: 1 },
      maxLines: { type: "integer", minimum: 1, maximum: 500 },
    },
  },
};

describe("codemode host security hardening", () => {
  it("validates workspace tool arguments via valibot and rejects invalid args before executor dispatch", async () => {
    const executor = vi.fn(async () => ({ path: "src/a.ts", content: "ok" }));
    const handle = createCodemodeAgentTool({
      tools: [readWorkspaceFileToolForCodemode],
      executors: { readWorkspaceFile: executor },
      tenantKey: "install-validate",
      timeoutMs: 10_000,
    });
    expect(handle).toBeDefined();
    if (!handle) return;

    try {
      const badMissing = await handle.agentTool.execute(
        "tc-1",
        { code: "return await tools.readWorkspaceFile({});" },
        new AbortController().signal,
      );
      expect(badMissing.details.ok).toBe(false);
      expect(executor).not.toHaveBeenCalled();

      const badExtraField = await handle.agentTool.execute(
        "tc-2",
        { code: 'return await tools.readWorkspaceFile({ path: "src/a.ts", evil: true });' },
        new AbortController().signal,
      );
      expect(badExtraField.details.ok).toBe(false);
      expect(executor).not.toHaveBeenCalled();

      const badType = await handle.agentTool.execute(
        "tc-3",
        { code: 'return await tools.readWorkspaceFile({ path: "src/a.ts", startLine: 1.5 });' },
        new AbortController().signal,
      );
      expect(badType.details.ok).toBe(false);
      expect(executor).not.toHaveBeenCalled();

      const valid = await handle.agentTool.execute(
        "tc-4",
        { code: 'return await tools.readWorkspaceFile({ path: "src/a.ts", startLine: 1 });' },
        new AbortController().signal,
      );
      expect(valid.details.ok).toBe(true);
      expect(executor).toHaveBeenCalledTimes(1);
    } finally {
      await handle.closeActive();
    }
  });

  it("rejects prototype pollution keys in host input validation and isolates session store", async () => {
    const validator = compileJsonSchemaToValibot(readWorkspaceFileToolForCodemode.parameters);
    const pollutedInput: unknown = JSON.parse('{"path":"a.ts","__proto__":{"polluted":true}}');
    expect(() => validateCodemodeToolInput("readWorkspaceFile", validator, pollutedInput)).toThrow(
      /Forbidden property "__proto__"/,
    );

    const constructorInput: unknown = JSON.parse('{"path":"a.ts","constructor":{"bad":1}}');
    expect(() =>
      validateCodemodeToolInput("readWorkspaceFile", validator, constructorInput),
    ).toThrow(/Forbidden property "constructor"/);

    const handle = createCodemodeAgentTool({
      tools: [readWorkspaceFileToolForCodemode],
      executors: { readWorkspaceFile: async () => ({ path: "a.ts", content: "ok" }) },
      tenantKey: "install-proto",
      timeoutMs: 10_000,
    });
    expect(handle).toBeDefined();
    if (!handle) return;

    try {
      const result = await handle.agentTool.execute(
        "tc-proto",
        {
          code: 'store("__proto__", { hacked: true }); store("safe", JSON.parse(\'{"__proto__":{"hacked":true},"ok":1}\')); return load("safe");',
        },
        new AbortController().signal,
      );
      expect(result.details.ok).toBe(true);
      expect(({} as Record<string, unknown>).hacked).toBeUndefined();
    } finally {
      await handle.closeActive();
    }
  });

  it("caps oversized stdout and return buffers strictly at 32 KiB including multi-byte UTF-8", async () => {
    const bigAscii = capCodemodeOutputBytes("a".repeat(200_000));
    expect(Buffer.byteLength(bigAscii, "utf8")).toBeLessThanOrEqual(CODEMODE_MAX_OUTPUT_BYTES);
    expect(bigAscii).toContain("[truncated:");

    const bigEmoji = capCodemodeOutputBytes("🚀".repeat(20_000));
    expect(Buffer.byteLength(bigEmoji, "utf8")).toBeLessThanOrEqual(CODEMODE_MAX_OUTPUT_BYTES);
    expect(bigEmoji.includes("\uFFFD")).toBe(false);

    const handle = createCodemodeAgentTool({
      tools: [readWorkspaceFileToolForCodemode],
      executors: { readWorkspaceFile: async () => ({ path: "a.ts", content: "ok" }) },
      tenantKey: "install-cap",
      timeoutMs: 10_000,
    });
    expect(handle).toBeDefined();
    if (!handle) return;

    try {
      const result = await handle.agentTool.execute(
        "tc-cap",
        {
          code: 'for (let i = 0; i < 40; i += 1) { text("x".repeat(4000)); } return "done";',
        },
        new AbortController().signal,
      );
      const textItem = result.content[0];
      expect(textItem?.type).toBe("text");
      if (textItem?.type === "text") {
        expect(Buffer.byteLength(textItem.text, "utf8")).toBeLessThanOrEqual(
          CODEMODE_MAX_OUTPUT_BYTES + 1024,
        );
        expect(textItem.text).toContain("[truncated:");
      }
    } finally {
      await handle.closeActive();
    }
  });

  it("terminates an infinite loop via timeout / hard worker watchdog and frees capacity", async () => {
    const pool = createCodemodeWorkerPool({
      maxWorkers: 2,
      maxWorkersPerTenant: 1,
      waitTimeoutMs: 5_000,
    });
    const handle = createCodemodeAgentTool({
      tools: [readWorkspaceFileToolForCodemode],
      executors: { readWorkspaceFile: async () => ({ path: "a.ts", content: "ok" }) },
      tenantKey: "install-loop",
      workerPool: pool,
      timeoutMs: 250,
      watchdogGraceMs: 100,
    });
    expect(handle).toBeDefined();
    if (!handle) return;

    try {
      const startedAt = Date.now();
      const result = await handle.agentTool.execute(
        "tc-loop",
        { code: "while (true) {}" },
        new AbortController().signal,
      );
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(result.details.ok).toBe(false);
      expect(result.isError).toBe(true);

      const nextSlot = await pool.acquire("install-loop");
      nextSlot.release();
      expect(pool.snapshot().activeTotal).toBe(0);
    } finally {
      await handle.closeActive();
    }
  });

  it("uses installation tenant keys so two installations each get two workers within the global limit", async () => {
    const pool = createCodemodeWorkerPool({
      maxWorkers: 4,
      maxWorkersPerTenant: 2,
      waitTimeoutMs: 5_000,
    });
    const installationA = "installation:101";
    const installationB = "installation:202";

    const a1 = await pool.acquire(installationA);
    const a2 = await pool.acquire(installationA);
    const b1 = await pool.acquire(installationB);
    const b2 = await pool.acquire(installationB);
    expect(pool.snapshot()).toEqual({
      activeTotal: 4,
      activeByTenant: { [installationA]: 2, [installationB]: 2 },
      queuedTotal: 0,
    });

    const a3Pending = pool.acquire(installationA);
    expect(pool.snapshot().queuedTotal).toBe(1);
    a1.release();
    const a3 = await a3Pending;
    expect(pool.snapshot()).toEqual({
      activeTotal: 4,
      activeByTenant: { [installationA]: 2, [installationB]: 2 },
      queuedTotal: 0,
    });

    a2.release();
    a3.release();
    b1.release();
    b2.release();
  });

  it("avoids the shared default tenant when a codemode handle has no tenant key", () => {
    const customPool = createCodemodeWorkerPool({
      maxWorkers: 4,
      maxWorkersPerTenant: 2,
      waitTimeoutMs: 5_000,
    });
    const sharedKey = resolveCodemodeTenantKey({});
    expect(sharedKey).toMatch(/^session:/);
    expect(sharedKey).not.toBe("default");
    expect(resolveCodemodeTenantKey({ workerPool: customPool })).toBe("default");
    expect(resolveCodemodeTenantKey({ workerPool: customPool, tenantKey: 101 })).toBe("101");
    expect(resolveCodemodeTenantKey({ tenantKey: "installation:101" })).toBe("installation:101");
  });

  it("enforces per-tenant concurrency caps and round-robin fairness so one tenant cannot starve another", async () => {
    const pool = createCodemodeWorkerPool({
      maxWorkers: 4,
      maxWorkersPerTenant: 2,
      waitTimeoutMs: 5_000,
    });

    const a1 = await pool.acquire("tenant-a");
    const a2 = await pool.acquire("tenant-a");
    const a3Pending = pool.acquire("tenant-a");

    expect(pool.snapshot()).toEqual({
      activeTotal: 2,
      activeByTenant: { "tenant-a": 2 },
      queuedTotal: 1,
    });

    const b1 = await pool.acquire("tenant-b");
    const b2 = await pool.acquire("tenant-b");
    expect(pool.snapshot()).toEqual({
      activeTotal: 4,
      activeByTenant: { "tenant-a": 2, "tenant-b": 2 },
      queuedTotal: 1,
    });

    const grantedOrder: string[] = [];
    const c1Pending = pool.acquire("tenant-c").then((slot) => {
      grantedOrder.push("tenant-c");
      return slot;
    });
    const a3Tracked = a3Pending.then((slot) => {
      grantedOrder.push("tenant-a");
      return slot;
    });

    b1.release();
    const c1 = await c1Pending;
    expect(grantedOrder).toEqual(["tenant-c"]);

    a1.release();
    const a3 = await a3Tracked;
    expect(grantedOrder).toEqual(["tenant-c", "tenant-a"]);

    a2.release();
    b2.release();
    c1.release();
    a3.release();
    expect(pool.snapshot()).toEqual({
      activeTotal: 0,
      activeByTenant: {},
      queuedTotal: 0,
    });
  });
});
