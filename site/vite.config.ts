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

const siteDir = fileURLToPath(new URL(".", import.meta.url));
const renderer = process.env.SITE_RENDERER === "react-dom" ? "react-dom" : "redact";
const outDir = process.env.SITE_OUT_DIR ?? "dist";

export default defineConfig(({ isSsrBuild }) => {
  const plugins: PluginOption[] = [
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
    );
  }
  return {
    appType: "spa",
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
      "import.meta.env.VITE_SITE_RELEASE": JSON.stringify(
        process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.SITE_RELEASE ?? "dev",
      ),
    },
  };
});
