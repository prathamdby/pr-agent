import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "bun:test";
import { analyzeBuild, checkBudgets } from "../scripts/check-budgets.mjs";

const siteDir = fileURLToPath(new URL("..", import.meta.url));
const distDir = path.join(siteDir, "dist");

describe("site size budgets", () => {
  it("keeps the built cold entry, route startup, and first-view CSS under budget", () => {
    const { report, failures } = checkBudgets(distDir);
    expect(failures).toEqual([]);
    expect(report.coldEntryJs.bytes).toBeGreaterThan(0);
    expect(report.coldEntryJs.bytes).toBeLessThanOrEqual(150_000);
    expect(report.routeStartupJs.bytes).toBeGreaterThan(0);
    expect(report.routeStartupJs.bytes).toBeLessThanOrEqual(50_000);
    expect(report.firstViewCss.bytes).toBeGreaterThan(0);
    expect(report.firstViewCss.bytes).toBeLessThanOrEqual(20_000);
    expect(report.firstViewCss.assets.every((asset) => asset.file.endsWith(".css"))).toBe(true);
    expect(report.coldEntryJs.assets.every((asset) => asset.file.endsWith(".js"))).toBe(true);
  });

  it("counts each asset once across shell, route chunks, and preloads", () => {
    const report = analyzeBuild(distDir);
    const coldFiles = report.coldEntryJs.assets.map((asset) => asset.file);
    expect(new Set(coldFiles).size).toBe(coldFiles.length);
    const routeFiles = new Set(report.routeStartupJs.assets.map((asset) => asset.file));
    expect([...routeFiles].every((file) => coldFiles.includes(file))).toBe(true);
  });

  it("fails the existing build when each budget is planted at 1 byte", () => {
    for (const [label, budgetKey] of [
      ["Cold-entry JS", "coldEntryJs"],
      ["Route startup JS", "routeStartupJs"],
      ["First-view CSS", "firstViewCss"],
    ] as const) {
      const budgets = { coldEntryJs: 150_000, routeStartupJs: 50_000, firstViewCss: 20_000 };
      budgets[budgetKey] = 1;
      const { failures } = checkBudgets(distDir, budgets);
      expect(failures.length).toBe(1);
      expect(failures[0]).toContain(label);
      expect(failures[0]).toContain("exceeds 1 B");
    }
  });
});
