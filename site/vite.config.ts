import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import stylex from "@stylexjs/unplugin";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";
import { redact } from "@tanstack/redact/vite";
import { defineConfig, type PluginOption } from "vite";
import { contentRevisionBuildPlugin } from "./lib/contentRevisionPlugin.ts";
import {
  llmsTxtBuildPlugin,
  llmsTxtServePlugin,
  llmsClientNudgePlugin,
} from "./lib/llmsTxtPlugins.ts";
import { routeManifestVitePlugin } from "./lib/routeManifestVitePlugin.ts";
import { readPreparedRevisionDates, resolveRevisionDates } from "./scripts/revisionDates.ts";

const DEFERRED_SECTION =
  /\/(providers|features|use-cases|capabilities|pricing|alternatives|faq|quickstart|cta-banner|icons-deferred)\.tsx?$/;
const DEFERRED_SECTION_DEPENDENCY =
  /\/(components\/(brand-logos|code-block|github-output\/(verification-report|description-block|ask-reply)|provider-logos-deferred)|lib\/content)\.tsx?$/;

function collapseClientSharedChunks(): PluginOption {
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
          /\/site\/(app|components|lib|styles)\//.test(id) &&
          !/\.css($|\?)/.test(id) &&
          !id.includes("entry-client") &&
          !id.includes("lib/analytics") &&
          !DEFERRED_SECTION.test(id) &&
          !DEFERRED_SECTION_DEPENDENCY.test(id),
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

const siteDir = fileURLToPath(new URL(".", import.meta.url));
const renderer = process.env.SITE_RENDERER === "react-dom" ? "react-dom" : "redact";
const outDir = process.env.SITE_OUT_DIR ?? "dist";

export default defineConfig(({ command, isSsrBuild, isPreview }) => {
  const revisionDates =
    command === "build"
      ? readPreparedRevisionDates({ siteDir })
      : resolveRevisionDates({ siteDir });
  const plugins: PluginOption[] = [
    collapseClientSharedChunks(),
    tanstackRouter({
      target: "react",
      routesDirectory: "app/routes",
      generatedRouteTree: "routeTree.gen.ts",
      autoCodeSplitting: true,
    }),
    stylex.vite({
      runtimeInjection: false,
      devMode: "full",
      useCSSLayers: true,
    }),
    react(),
    babel({ presets: [reactCompilerPreset()] }),
    ...(renderer === "redact" ? [redact()] : []),
  ];
  if (!isSsrBuild) {
    plugins.push(
      llmsClientNudgePlugin(),
      llmsTxtBuildPlugin(),
      llmsTxtServePlugin(),
      contentRevisionBuildPlugin(),
      routeManifestVitePlugin({ revisionDates }),
    );
  }
  return {
    appType: command === "serve" && !isPreview ? "custom" : "spa",
    ssr: { noExternal: true },
    resolve: {
      alias: { "@": resolve(siteDir) },
    },
    plugins,
    build: {
      outDir: isSsrBuild ? ".ssr" : outDir,
      emptyOutDir: true,
      manifest: !isSsrBuild,
      ssr: isSsrBuild ? "app/entry-server.tsx" : undefined,
      modulePreload: false,
      copyPublicDir: !isSsrBuild,
    },
    define: {
      __SITE_RENDERER__: JSON.stringify(renderer),
      LANDING_REVISED_AT: JSON.stringify(revisionDates.landing),
      "import.meta.env.VITE_SITE_RELEASE": JSON.stringify(
        process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.SITE_RELEASE ?? "dev",
      ),
    },
  };
});
