import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizePath, type ModuleNode, type Plugin, type ViteDevServer } from "vite";
import { llmsNudgeTitle, renderLlmsTxt } from "./llmsKnowledge.ts";

const siteDir = fileURLToPath(new URL("..", import.meta.url));
const llmsKnowledgePath = resolve(siteDir, "lib/llmsKnowledge.ts");
const nudgeModulePath = resolve(siteDir, "lib/llmsNudge.ts");

export const LLMS_TXT_MISMATCH = "site/public/llms.txt does not match renderLlmsTxt()";

export type LlmsTxtIo = {
  readonly readFileSync?: typeof readFileSync;
  readonly writeFileSync?: typeof writeFileSync;
  readonly render?: () => string | Promise<string>;
};

function committedPath() {
  return ((pinnedReturn: string) => pinnedReturn)(resolve(siteDir, "public/llms.txt"));
}

export function llmsWatchedModules() {
  return ((pinnedReturn: readonly string[]) => pinnedReturn)(
    [
      "generatedRegistry.json",
      "llmsKnowledgeBuilder.ts",
      "llmsKnowledge.ts",
      "agentResources.ts",
      "discovery.ts",
      "content.ts",
      "heroContent.ts",
      "acceptLanguage.ts",
      "site.ts",
    ].map((name) => resolve(siteDir, "lib", name)),
  );
}

function invalidateGraphModules(server: ViteDevServer, files: readonly string[]) {
  const graph = server.moduleGraph;
  if (graph === undefined || typeof graph.getModulesByFile !== "function") {
    return;
  }
  const seen = new Set<ModuleNode>();
  const invalidateWithImporters = (mod: ModuleNode) => {
    if (seen.has(mod)) return;
    seen.add(mod);
    if (typeof graph.invalidateModule === "function") {
      graph.invalidateModule(mod);
    }
    if (mod.importers instanceof Set) {
      for (const importer of mod.importers) {
        invalidateWithImporters(importer);
      }
    }
  };
  for (const file of files) {
    const mods = graph.getModulesByFile(normalizePath(file));
    if (mods === undefined) continue;
    for (const mod of mods) {
      invalidateWithImporters(mod);
    }
  }
}

async function loadFreshKnowledgeModule(
  server: ViteDevServer,
  watched: readonly string[],
): Promise<object | null> {
  if (typeof server.ssrLoadModule !== "function") {
    return null;
  }
  invalidateGraphModules(server, [...watched, nudgeModulePath]);
  const loaded: unknown = await server.ssrLoadModule(normalizePath(llmsKnowledgePath));
  return typeof loaded === "object" && loaded !== null ? loaded : null;
}

function reportDevReloadError(server: ViteDevServer, label: string, error: unknown) {
  if (error instanceof Error && typeof server.ssrFixStacktrace === "function") {
    server.ssrFixStacktrace(error);
  }
  const detail = error instanceof Error ? error.message : String(error);
  const logger = server.config?.logger;
  if (logger !== undefined && typeof logger.error === "function") {
    logger.error(`[${label}] failed to reload llms knowledge: ${detail}`, {
      error: error instanceof Error ? error : undefined,
    });
  }
}

function createSerializedReloader(server: ViteDevServer, label: string, task: () => Promise<void>) {
  let queue: Promise<void> = Promise.resolve();
  return () => {
    queue = queue.then(async () => {
      try {
        await task();
      } catch (error) {
        reportDevReloadError(server, label, error);
      }
    });
  };
}

export function llmsTxtBuildPlugin(io: LlmsTxtIo = {}) {
  const read = io.readFileSync ?? readFileSync;
  const render = io.render ?? renderLlmsTxt;
  const path = committedPath();
  return ((pinnedReturn: Plugin) => pinnedReturn)({
    name: "emit-llms-txt-build",
    apply: "build",
    async buildStart() {
      const rendered = await render();
      const onDisk = read(path, "utf8");
      if (onDisk !== rendered) {
        throw new Error(LLMS_TXT_MISMATCH);
      }
    },
  });
}

export function llmsTxtServePlugin(io: LlmsTxtIo = {}) {
  const write = io.writeFileSync ?? writeFileSync;
  const path = committedPath();
  const watched = llmsWatchedModules();
  const normalizedWatched = new Set(watched.map((file) => normalizePath(file)));
  return ((pinnedReturn: Plugin) => pinnedReturn)({
    name: "emit-llms-txt-serve",
    apply: "serve",
    configureServer(server) {
      const renderFresh = async () => {
        if (io.render !== undefined) {
          return await io.render();
        }
        const mod = await loadFreshKnowledgeModule(server, watched);
        const fn: unknown = mod !== null ? Reflect.get(mod, "renderLlmsTxt") : undefined;
        if (typeof fn === "function") {
          const rendered: unknown = fn();
          if (typeof rendered === "string") return rendered;
        }
        return renderLlmsTxt();
      };
      const scheduleRewrite = createSerializedReloader(server, "emit-llms-txt-serve", async () => {
        const rendered = await renderFresh();
        write(path, rendered);
      });
      const onFileEvent = (file: string) => {
        if (normalizedWatched.has(normalizePath(file))) {
          scheduleRewrite();
        }
      };
      scheduleRewrite();
      server.watcher.add([...watched]);
      server.watcher.on("change", onFileEvent);
      server.watcher.on("add", onFileEvent);
    },
  });
}

export function llmsClientNudgePlugin() {
  const watched = llmsWatchedModules();
  const normalizedWatched = new Set(watched.map((file) => normalizePath(file)));
  const normalizedNudgePath = normalizePath(nudgeModulePath).replaceAll("\\", "/");
  let latestTitle = llmsNudgeTitle();
  return ((pinnedReturn: Plugin) => pinnedReturn)({
    name: "llms-client-nudge-inline",
    enforce: "pre",
    configureServer(server) {
      const scheduleRefresh = createSerializedReloader(
        server,
        "llms-client-nudge-inline",
        async () => {
          const mod = await loadFreshKnowledgeModule(server, watched);
          const fn: unknown = mod !== null ? Reflect.get(mod, "llmsNudgeTitle") : undefined;
          if (typeof fn === "function") {
            const next: unknown = fn();
            if (typeof next === "string") {
              latestTitle = next;
            }
          }
        },
      );
      const onFileEvent = (file: string) => {
        if (normalizedWatched.has(normalizePath(file))) {
          scheduleRefresh();
        }
      };
      server.watcher.add([...watched]);
      server.watcher.on("change", onFileEvent);
      server.watcher.on("add", onFileEvent);
    },
    load(id, options) {
      const cleanId = normalizePath(id.split("?", 1)[0] ?? id).replaceAll("\\", "/");
      if (cleanId !== normalizedNudgePath) return null;
      const isClient =
        this.environment !== undefined ? this.environment.name === "client" : options?.ssr !== true;
      if (!isClient) return null;
      return `export function llmsNudgeTitle() { return ${JSON.stringify(latestTitle)}; }\n`;
    },
  });
}
