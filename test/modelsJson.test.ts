import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import {
  createSessionModels,
  loadModelsJsonCatalog,
  parseModelsJsonCatalog,
} from "../src/agent/runtime/modelsCatalog.ts";
import { makeTestConfig } from "./helpers/config.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertPiModelSelection,
  resolveModelsJsonPath,
} from "../src/agent/runtime/modelsCatalog.ts";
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

  it("resolveModelsJsonPath returns null when the file is absent", () => {
    expect(resolveModelsJsonPath(tempDir())).toBeNull();
  });

  it("resolveModelsJsonPath returns the absolute path when present", () => {
    const dir = tempDir();
    const path = join(dir, "models.json");
    writeFileSync(path, JSON.stringify({ providers: {} }));
    expect(resolveModelsJsonPath(dir)).toBe(path);
  });

  it("resolveModelsJsonPath prefers MODELS_JSON_PATH when the file exists", () => {
    const dir = tempDir();
    const explicit = join(dir, "custom-catalog.json");
    writeFileSync(explicit, JSON.stringify({ providers: {} }));
    expect(
      resolveModelsJsonPath({
        cwd: tempDir(),
        explicitPath: explicit,
      }),
    ).toBe(explicit);
  });

  it("resolveModelsJsonPath throws when MODELS_JSON_PATH is set but missing", () => {
    const missing = join(tempDir(), "missing-models.json");
    expect(() =>
      resolveModelsJsonPath({
        cwd: tempDir(),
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

  it("skips Pi catalog validation on ROLE=web", async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "models.json"),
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
      PI_PROVIDER: "ollama",
      PI_MODEL: "missing-model",
    });
    expect(cfg.models.jsonPath).toBe(join(dir, "models.json"));
    expect(cfg.models.provider).toBe("ollama");
    expect(cfg.models.model).toBe("missing-model");
    expect(cfg.models.api).toBe("web-unvalidated");
  });

  it("loads custom provider selection from project models.json on ROLE=worker", async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "models.json"),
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
      PI_PROVIDER: "ollama",
      PI_MODEL: "llama3.1:8b",
    });
    expect(cfg.models.jsonPath).toBe(join(dir, "models.json"));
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

  it("rejects invalid selection when models.json is present on ROLE=worker", async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "models.json"),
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
