import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["oracles/**/*.oracle.ts"],
    pool: "forks",
    setupFiles: ["test/setup/evlog.ts"],
  },
});
