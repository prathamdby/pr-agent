import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizePath, type Plugin } from "vite";
import { llmsNudgeTitle, renderLlmsTxt } from "./llmsKnowledge.ts";

const siteDir = fileURLToPath(new URL("..", import.meta.url));

export const LLMS_TXT_MISMATCH = "site/public/llms.txt does not match renderLlmsTxt()";

export type LlmsTxtIo = {
  readonly readFileSync?: typeof readFileSync;
  readonly writeFileSync?: typeof writeFileSync;
  readonly render?: () => string;
};

function committedPath() {
  return ((pinnedReturn: string) => pinnedReturn)(resolve(siteDir, "public/llms.txt"));
}

function watchedModules() {
  return ((pinnedReturn: readonly string[]) => pinnedReturn)(
    [
      "llmsKnowledge.ts",
      "agentResources.ts",
      "discovery.ts",
      "content.ts",
      "acceptLanguage.ts",
      "site.ts",
    ].map((name) => resolve(siteDir, "lib", name)),
  );
}

export function llmsTxtBuildPlugin(io: LlmsTxtIo = {}) {
  const read = io.readFileSync ?? readFileSync;
  const render = io.render ?? renderLlmsTxt;
  const path = committedPath();
  return ((pinnedReturn: Plugin) => pinnedReturn)({
    name: "emit-llms-txt-build",
    apply: "build",
    buildStart() {
      const rendered = render();
      const onDisk = read(path, "utf8");
      if (onDisk !== rendered) {
        throw new Error(LLMS_TXT_MISMATCH);
      }
    },
  });
}

export function llmsTxtServePlugin(io: LlmsTxtIo = {}) {
  const write = io.writeFileSync ?? writeFileSync;
  const render = io.render ?? renderLlmsTxt;
  const path = committedPath();
  const watched = watchedModules();
  const rewrite = () => {
    write(path, render());
  };
  return ((pinnedReturn: Plugin) => pinnedReturn)({
    name: "emit-llms-txt-serve",
    apply: "serve",
    configureServer(server) {
      rewrite();
      server.watcher.add([...watched]);
      server.watcher.on("change", (file) => {
        if (watched.includes(file)) rewrite();
      });
    },
  });
}

export function llmsClientNudgePlugin() {
  const nudgeModulePath = resolve(siteDir, "lib/llmsNudge.ts");
  return ((pinnedReturn: Plugin) => pinnedReturn)({
    name: "llms-client-nudge-inline",
    enforce: "pre",
    load(id, options) {
      const cleanId = normalizePath(id.split("?", 1)[0] ?? id).replaceAll("\\", "/");
      if (cleanId !== normalizePath(nudgeModulePath).replaceAll("\\", "/")) return null;
      const isClient =
        this.environment !== undefined ? this.environment.name === "client" : options?.ssr !== true;
      if (!isClient) return null;
      return `export function llmsNudgeTitle() { return ${JSON.stringify(llmsNudgeTitle())}; }\n`;
    },
  });
}
