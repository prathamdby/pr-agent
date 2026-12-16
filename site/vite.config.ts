import type { IncomingMessage } from "node:http";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { redact } from "@tanstack/redact/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import tailwindcss from "@tailwindcss/vite";
import viteReact from "@vitejs/plugin-react";
import { nitro } from "nitro/vite";
import { defineConfig, type Plugin } from "vite";
import { authMarkdownResponse, skillMarkdownResponse } from "./lib/agentDiscovery.ts";
import {
  AGENT_INSTRUCTIONS,
  AUTH_MD,
  LANDING_PAGE_MARKDOWN,
  LLMS_TXT_PROFILE,
  READ_PR_AGENT_SKILL,
} from "./lib/agentResources.ts";
import { contentRevisionBuildPlugin } from "./lib/contentRevisionPlugin.ts";
import type { ConditionalHeaders } from "./lib/contentRevision.ts";
import {
  llmsClientNudgePlugin,
  llmsTxtBuildPlugin,
  llmsTxtServePlugin,
} from "./lib/llmsTxtPlugins.ts";
import {
  agentInstructionsResponse,
  homeMarkdownDocumentResponse,
  llmsProfileResponse,
} from "./lib/siteHttp.ts";

const siteDir = fileURLToPath(new URL(".", import.meta.url));

function headerValue(value: string | string[] | undefined) {
  if (value === undefined) {
    return ((pinnedReturn: string | null) => pinnedReturn)(null);
  }
  return ((pinnedReturn: string | null) => pinnedReturn)(
    Array.isArray(value) ? value.join(", ") : value,
  );
}

function conditionalFromNode(request: IncomingMessage) {
  return ((pinnedReturn: ConditionalHeaders) => pinnedReturn)({
    ifNoneMatch: headerValue(request.headers["if-none-match"]),
    ifModifiedSince: headerValue(request.headers["if-modified-since"]),
  });
}

const DEFERRED_SECTION =
  /\/(providers|features|use-cases|capabilities|pricing|alternatives|faq|quickstart|cta-banner|icons-deferred)\.[jt]sx?$/;

function collapseClientSharedChunks(): Plugin {
  return {
    name: "collapse-client-shared-chunks",
    apply: "build",
    configEnvironment(name, options) {
      if (name !== "client") {
        return;
      }
      options.build ??= {};
      options.build.modulePreload = false;
      const current = options.build.rolldownOptions ?? {};
      const output = current.output;
      const group = {
        name: "critical",
        priority: 30,
        minSize: 0,
        test: (id: string) =>
          id.includes("/site/") && !id.includes("node_modules") && !DEFERRED_SECTION.test(id),
      };
      const applySplit = (item: Exclude<typeof output, readonly unknown[] | undefined>) => {
        const splitting = item.codeSplitting;
        const previous = typeof splitting === "object" && splitting !== null ? splitting : {};
        return {
          ...item,
          codeSplitting: {
            ...previous,
            groups: [...(previous.groups ?? []), group],
          },
        };
      };
      options.build.rolldownOptions = {
        ...current,
        output: Array.isArray(output)
          ? output.map((item) => applySplit(item))
          : applySplit(output ?? {}),
      };
    },
  };
}

function serveMarkdownRoutesInDev() {
  const routes = new Map<string, (request: IncomingMessage) => Response>([
    [
      LANDING_PAGE_MARKDOWN.path,
      (request) =>
        homeMarkdownDocumentResponse(
          headerValue(request.headers["accept-language"]),
          conditionalFromNode(request),
        ),
    ],
    [AGENT_INSTRUCTIONS.path, (request) => agentInstructionsResponse(conditionalFromNode(request))],
    [LLMS_TXT_PROFILE.path, (request) => llmsProfileResponse(conditionalFromNode(request))],
    [AUTH_MD.path, () => authMarkdownResponse()],
    [READ_PR_AGENT_SKILL.path, () => skillMarkdownResponse()],
  ]);
  return ((pinnedReturn: Plugin) => pinnedReturn)({
    name: "serve-markdown-routes-dev",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const build = routes.get((request.url ?? "").split("?")[0] ?? "");
        if (build === undefined) {
          next();
          return;
        }
        const built = build(request);
        built
          .text()
          .then((body) => {
            response.statusCode = built.status;
            for (const [name, value] of built.headers) {
              response.setHeader(name, value);
            }
            response.end(body);
          })
          .catch(next);
      });
    },
  });
}

export default defineConfig({
  ssr: { noExternal: true },
  server: {
    port: 3000,
  },
  resolve: {
    alias: {
      "@": resolve(siteDir),
    },
  },
  plugins: [
    llmsClientNudgePlugin(),
    llmsTxtBuildPlugin(),
    llmsTxtServePlugin(),
    contentRevisionBuildPlugin(),
    collapseClientSharedChunks(),
    serveMarkdownRoutesInDev(),
    tailwindcss(),
    tanstackStart({
      srcDirectory: ".",
      router: {
        routesDirectory: "app",
      },
      prerender: {
        enabled: false,
      },
    }),
    viteReact(),
    redact(),
    nitro({
      preset: "vercel",
      vercel: {
        entryFormat: "node",
      },
      routeRules: {
        "/fonts/**": {
          headers: { "cache-control": "public, max-age=86400, stale-while-revalidate=604800" },
        },
        "/screenshots/**": {
          headers: { "cache-control": "public, max-age=604800, stale-while-revalidate=2592000" },
        },
        "/logo.png": {
          headers: { "cache-control": "public, max-age=86400, stale-while-revalidate=604800" },
        },
        "/favicon.png": {
          headers: { "cache-control": "public, max-age=86400, stale-while-revalidate=604800" },
        },
        "/apple-touch-icon.png": {
          headers: { "cache-control": "public, max-age=86400, stale-while-revalidate=604800" },
        },
        "/og-image.png": {
          headers: { "cache-control": "public, max-age=86400, stale-while-revalidate=604800" },
        },
      },
      hooks: {
        close() {
          rmSync(resolve(siteDir, ".vercel/output/static/llms.txt"), { force: true });
        },
      },
    }),
  ],
});
