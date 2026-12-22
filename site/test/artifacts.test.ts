import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "bun:test";
import { renderSiteHealth } from "../lib/agentDiscovery.ts";
import {
  entityTag,
  lastmodForSitemapPath,
  readRevisionManifest,
  REVISION_IDS,
} from "../lib/contentRevision.ts";
import { revisionHashes, sha256, stableDocumentBodies } from "../lib/contentRevisionCheck.ts";
import { renderSitemapXml } from "../lib/discovery.ts";
import { renderLlmsTxt } from "../lib/llmsKnowledge.ts";
import { handleSiteRequest } from "../lib/routeDispatcher.ts";
import { SITE_ORIGIN } from "../lib/site.ts";
import { builtHtmlDocuments } from "../lib/staticHtml.ts";

const siteDir = fileURLToPath(new URL("..", import.meta.url));
const distDir = path.join(siteDir, "dist");

function read(relPath: string) {
  return fs.readFileSync(path.join(distDir, relPath), "utf8");
}

function head(html: string) {
  const match = /<head>([\s\S]*?)<\/head>/.exec(html);
  if (!match) throw new Error("Missing head");
  return match[1] ?? "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(raw: string): unknown {
  return JSON.parse(raw);
}

function jsonLd(html: string) {
  const match = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error("Missing JSON-LD");
  const data = parseJson(match[1] ?? "");
  if (!isRecord(data) || typeof data["@context"] !== "string" || !Array.isArray(data["@graph"])) {
    throw new Error("Invalid JSON-LD");
  }
  return { context: data["@context"], graph: data["@graph"] };
}

function manifestCss() {
  const manifest = parseJson(read(".vite/manifest.json"));
  if (!isRecord(manifest)) throw new Error("Invalid manifest");
  const entry = manifest["index.html"];
  if (!isRecord(entry) || !Array.isArray(entry.css)) return [];
  return entry.css.filter((file): file is string => typeof file === "string");
}

describe("prerendered site artifacts", () => {
  it("prerenders the full landing page with head metadata, JSON-LD, and every section", () => {
    const html = read("index.html");
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<html lang="en" class="scroll-root">');
    const headHtml = head(html);
    expect(headHtml).toContain(`<link rel="canonical" href="${SITE_ORIGIN}/"/>`);
    expect(headHtml).toContain('name="robots" content="index, follow');
    expect(headHtml).toContain(`property="og:url" content="${SITE_ORIGIN}/"`);
    expect(headHtml).toContain('rel="stylesheet"');
    expect(headHtml).not.toMatch(/<style\b/);
    const data = jsonLd(html);
    expect(data.context).toBe("https://schema.org");
    expect(data.graph.length).toBeGreaterThan(0);
    for (const id of [
      "main-content",
      "hero-heading",
      "providers",
      "features",
      "examples",
      "capabilities",
      "pricing",
      "alternatives",
      "faq",
      "usage",
      "cta-heading",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).not.toContain("__deferred_sections__");
  });

  it("prerenders a real 404 document without indexable head metadata", () => {
    const html = read("404.html");
    const headHtml = head(html);
    expect(headHtml).toContain('<meta name="robots" content="noindex, follow"/>');
    expect(headHtml).not.toContain('rel="canonical"');
    expect(headHtml).not.toContain('property="og:url"');
    expect(html).not.toContain("application/ld+json");
    expect(html).toContain("Go to the landing page");
  });

  it("emits every machine-readable file with the built llms.txt", () => {
    for (const file of [
      "robots.txt",
      "sitemap.xml",
      "llms.txt",
      "agents.md",
      "openapi.json",
      "index.md",
      "site.webmanifest",
      "health",
      "auth.md",
      ".well-known/ai-catalog.json",
      ".well-known/api-catalog",
      ".well-known/mcp/server-card.json",
      ".well-known/agent-skills/index.json",
      ".well-known/agent-skills/read-pr-agent/SKILL.md",
    ]) {
      expect(fs.existsSync(path.join(distDir, file))).toBe(true);
    }
    expect(read("llms.txt")).toBe(renderLlmsTxt());
    const registryJson = parseJson(
      fs.readFileSync(path.join(siteDir, "lib", "generatedRegistry.json"), "utf8"),
    );
    if (!isRecord(registryJson)) throw new Error("Invalid generatedRegistry.json");
    expect(registryJson).not.toHaveProperty("softwareVersion");
    expect(registryJson).not.toHaveProperty("version");
    expect(read("health")).toBe(renderSiteHealth());
    expect(read("robots.txt")).toContain(
      "Sitemap: https://pr-agent-prathamdby.vercel.app/sitemap.xml",
    );
    const openapi = parseJson(read("openapi.json"));
    if (!isRecord(openapi)) throw new Error("Invalid openapi document");
    expect(openapi).toHaveProperty("paths");
    const manifest = parseJson(read("site.webmanifest"));
    if (!isRecord(manifest)) throw new Error("Invalid web manifest");
    expect(manifest).toHaveProperty("name");
    expect(read("agents.md")).toContain("PR Agent");
    expect(read("index.md")).toContain("PR Agent");
  });

  it("emits a valid build-time revision manifest aligned with HTML and static bytes", async () => {
    expect(fs.existsSync(path.join(siteDir, "content-revision.json"))).toBe(false);
    expect(fs.existsSync(path.join(distDir, ".generated"))).toBe(false);
    expect(fs.existsSync(path.join(siteDir, "public", ".generated"))).toBe(false);
    const manifest = readRevisionManifest(
      parseJson(fs.readFileSync(path.join(siteDir, ".generated", "content-revision.json"), "utf8")),
    );
    const dates = {
      landing: manifest.landing.revisedAt,
      llms: manifest.llms.revisedAt,
      agents: manifest.agents.revisedAt,
      openapi: manifest.openapi.revisedAt,
      sitemap: manifest.sitemap.revisedAt,
    };
    const hashes = revisionHashes(stableDocumentBodies(dates));
    for (const id of REVISION_IDS) {
      expect(manifest[id].hash).toBe(hashes[id]);
    }
    const htmlBytes = fs.readFileSync(path.join(distDir, "index.html"));
    expect(manifest.landingHtml.hash).toBe(sha256(htmlBytes));
    expect(manifest.landingHtml.revisedAt).toBe(manifest.landing.revisedAt);
    expect(read("sitemap.xml")).toBe(
      renderSitemapXml((pathname) => lastmodForSitemapPath(pathname, manifest)),
    );
    const website = jsonLd(htmlBytes.toString("utf8")).graph.find(
      (node) => isRecord(node) && node["@type"] === "WebSite",
    );
    expect(isRecord(website) && website.dateModified).toBe(manifest.landing.revisedAt);
    const docs = builtHtmlDocuments();
    const homeHtml = await handleSiteRequest(
      new Request("https://example.test/", { headers: { Accept: "text/html" } }),
      docs,
    );
    expect(homeHtml.headers.get("etag")).toBe(entityTag(manifest.landingHtml.hash));
    const homeMd = await handleSiteRequest(
      new Request("https://example.test/", { headers: { Accept: "text/markdown" } }),
      docs,
    );
    expect(homeMd.headers.get("etag")).toBe(entityTag(manifest.landing.hash, "typescript"));
    for (const file of fs
      .readdirSync(path.join(distDir, "assets"))
      .filter((name) => name.endsWith(".js"))) {
      const code = fs.readFileSync(path.join(distDir, "assets", file), "utf8");
      expect(code).not.toContain("node:fs");
      expect(code).not.toContain("node:crypto");
      expect(code).not.toContain("node:child_process");
      expect(code).not.toContain("node:path");
    }
  });

  it("extracts StyleX CSS and compiles components with React Compiler", () => {
    const css = manifestCss();
    expect(css.length).toBeGreaterThan(0);
    for (const file of css) {
      const body = fs.readFileSync(path.join(distDir, file), "utf8");
      expect(body).toContain("--color-surface");
      expect(body).toContain("x78zum5");
    }
    const jsFiles = fs
      .readdirSync(path.join(distDir, "assets"))
      .filter((file) => file.endsWith(".js"));
    const compilerMarkers = jsFiles.filter((file) =>
      fs.readFileSync(path.join(distDir, "assets", file), "utf8").includes("memo_cache_sentinel"),
    );
    expect(compilerMarkers.length).toBeGreaterThan(0);
  });

  it("compiles reduced-motion-gated hero and tab entrance keyframes", () => {
    const css = manifestCss()
      .map((file) => fs.readFileSync(path.join(distDir, file), "utf8"))
      .join("\n");
    expect(css).toContain("@keyframes rise");
    expect(css).toContain("@keyframes panel-in");
    const marker = /@media\s*\(prefers-reduced-motion:\s*no-preference\)/g;
    const gatedBlocks: string[] = [];
    for (const match of css.matchAll(marker)) {
      const open = css.indexOf("{", match.index);
      let depth = 0;
      let end = -1;
      for (let index = open; index < css.length; index += 1) {
        const char = css[index];
        if (char === "{") {
          depth += 1;
        } else if (char === "}") {
          depth -= 1;
          if (depth === 0) {
            end = index;
            break;
          }
        }
      }
      expect(end).toBeGreaterThan(open);
      gatedBlocks.push(css.slice(open, end));
    }
    expect(gatedBlocks.length).toBeGreaterThan(0);
    const gated = gatedBlocks.join("\n");
    expect(gated).toContain("animation-name: rise");
    expect(gated).toContain("animation-delay: 60ms");
    expect(gated).toContain("animation-delay: .12s");
    expect(gated).toMatch(/\.tabs-shell\[data-panel-motion="?pointer"?\]/);
    expect(gated).toContain("var(--animate-panel-in)");
  });

  it("resolves type-aware site lint rules with the built-in linter", () => {
    const fixture = path.join(siteDir, "test", `__lint_guard_${process.pid}.ts`);
    fs.writeFileSync(
      fixture,
      "async function probe() {\n  return 1;\n}\n\nexport function caller() {\n  probe();\n}\n",
    );
    try {
      const result = spawnSync(
        process.execPath,
        [
          "lint",
          "--no-script",
          "--config",
          "oxlint.json",
          "--deny-warnings",
          path.relative(siteDir, fixture),
        ],
        { cwd: siteDir, encoding: "utf8" },
      );
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.status).toBe(1);
      expect(output).toContain("no-floating-promises");
      expect(output).toContain("Promises must be awaited");
    } finally {
      fs.rmSync(fixture, { force: true });
    }
  });
});
