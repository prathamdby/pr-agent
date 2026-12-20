import { defineConfig, mergeConfig } from "vite";
import base from "../vite.config.ts";

export default defineConfig((env) => {
  const resolved = typeof base === "function" ? base(env) : base;
  return mergeConfig(resolved, { optimizeDeps: { noDiscovery: true, include: [] } });
});
