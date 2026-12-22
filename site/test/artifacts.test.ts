import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "bun:test";
import { GET as documentGet, HEAD as documentHead } from "../api/document.ts";
import { GET as homeGet, HEAD as homeHead } from "../api/home.ts";
import { GET as indexMdGet, HEAD as indexMdHead } from "../api/index-md.ts";
import { GET as llmsGet, HEAD as llmsHead } from "../api/llms.ts";
import { GET as llmsJsonGet, HEAD as llmsJsonHead } from "../api/llms-json.ts";
import { GET as mcpGet, HEAD as mcpHead, POST as mcpPost } from "../api/mcp.ts";
import { GET as notFoundGet, HEAD as notFoundHead } from "../api/not-found.ts";
import { renderLlmsTxt } from "../lib/llmsKnowledge.ts";
import {
  entityTag,
  lastmodForSitemapPath,
  readRevisionManifest,
  REVISION_IDS,
} from "../lib/contentRevision.ts";
import { revisionHashes, sha256, stableDocumentBodies } from "../lib/contentRevisionCheck.ts";
import { renderSitemapXml } from "../lib/discovery.ts";
import { renderSiteHealth } from "../lib/agentDiscovery.ts";
import { SITE_ORIGIN } from "../lib/site.ts";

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

  it("emits a valid build-time revision manifest aligned with HTML and static bytes", () => {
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
    const homeHtml = homeGet(
      new Request("https://example.test/", { headers: { Accept: "text/html" } }),
    );
    expect(homeHtml.headers.get("etag")).toBe(entityTag(manifest.landingHtml.hash));
    const homeMd = homeGet(
      new Request("https://example.test/", { headers: { Accept: "text/markdown" } }),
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
    const marker = "@media (prefers-reduced-motion: no-preference)";
    const start = css.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    const open = css.indexOf("{", start);
    let depth = 0;
    let end = -1;
    for (let index = open; index < css.length; index += 1) {
      const char = css[index];
      if (char === "{") depth += 1;
      if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          end = index;
          break;
        }
      }
    }
    expect(end).toBeGreaterThan(open);
    const gated = css.slice(open, end);
    expect(gated).toContain("animation-name: rise");
    expect(gated).toContain("animation-name: panel-in");
    expect(gated).toContain("animation-delay: 60ms");
    expect(gated).toContain("animation-delay: .12s");
  });
});

describe("Vercel API handlers", () => {
  it("negotiates markdown and HTML on /, keeps validators, and returns 406 for unacceptable types", async () => {
    const markdown = homeGet(
      new Request("https://example.test/", {
        headers: {
          Accept: "text/markdown",
          "Accept-Language": "en-us",
        },
      }),
    );
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-type")).toContain("text/markdown");
    expect(markdown.headers.get("vary")).toContain("Accept-Language");
    expect(markdown.headers.get("link")).toContain('</>; rel="canonical"');
    for (const accept of [
      "text/html",
      "text/html, text/markdown",
      "text/markdown;q=0, text/html",
    ]) {
      const html = homeGet(new Request("https://example.test/", { headers: { Accept: accept } }));
      expect(html.status).toBe(200);
      expect(html.headers.get("content-type")).toContain("text/html");
      expect(html.headers.get("vary")).toContain("Accept");
      expect(html.headers.get("etag")).toBeTruthy();
      expect(html.headers.get("last-modified")).toBeTruthy();
      expect(html.headers.get("x-frame-options")).toBe("DENY");
      expect(await html.text()).toContain('<div id="root">');
    }
    const first = homeGet(
      new Request("https://example.test/", { headers: { Accept: "text/html" } }),
    );
    const etag = first.headers.get("etag") ?? "";
    const cached = homeGet(
      new Request("https://example.test/", {
        headers: { Accept: "text/html", "If-None-Match": etag },
      }),
    );
    expect(cached.status).toBe(304);
    const markdownFirst = homeGet(
      new Request("https://example.test/", {
        headers: { Accept: "text/markdown;q=0.9, text/html;q=0.5" },
      }),
    );
    expect(markdownFirst.status).toBe(200);
    expect(markdownFirst.headers.get("content-type")).toContain("text/markdown");
    const unacceptable = homeGet(
      new Request("https://example.test/", { headers: { Accept: "application/pdf" } }),
    );
    expect(unacceptable.status).toBe(406);
    expect(unacceptable.headers.get("content-type")).toContain("text/plain");
    expect(unacceptable.headers.get("cache-control")).toBe("no-store");
    expect(unacceptable.headers.get("vary")).toBe("Accept");
    expect(unacceptable.headers.get("x-content-type-options")).toBe("nosniff");
    expect(unacceptable.headers.get("x-frame-options")).toBeNull();
    expect(await unacceptable.text()).toContain("Not Acceptable");
  });

  it("serves /index.md and BCP-47 language negotiation", () => {
    const response = indexMdGet(
      new Request("https://example.test/index.md", {
        headers: { "Accept-Language": "en-us, python" },
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/markdown");
    expect(response.headers.get("vary")).toBe("Accept-Language");
    expect(response.headers.get("link")).toContain('</>; rel="canonical"');
    const body = indexMdGet(new Request("https://example.test/index.md"));
    expect(body.status).toBe(200);
  });

  it("serves /llms and /llms/json as text and JSON", async () => {
    const text = llmsGet(new Request("https://example.test/llms"));
    expect(text.status).toBe(200);
    expect(text.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(text.headers.get("vary")).toBeNull();
    expect(llmsJsonGet(new Request("https://example.test/llms/json")).status).toBe(200);
    const json = llmsJsonGet(new Request("https://example.test/llms/json?query=self-host"));
    expect(json.headers.get("content-type")).toContain("application/json");
    const body: unknown = await json.json();
    if (!isRecord(body)) throw new Error("Expected JSON object");
    expect(body).toHaveProperty("query");
  });

  it("answers HEAD with GET status and headers and no body", async () => {
    const homeRequest = new Request("https://example.test/", {
      headers: { Accept: "text/html" },
    });
    const homeGetResponse = homeGet(homeRequest);
    const homeHeadResponse = await homeHead(homeRequest);
    expect(homeHeadResponse.status).toBe(homeGetResponse.status);
    expect(homeHeadResponse.headers.get("content-type")).toBe(
      homeGetResponse.headers.get("content-type"),
    );
    expect(homeHeadResponse.headers.get("cache-control")).toBe(
      homeGetResponse.headers.get("cache-control"),
    );
    expect(homeHeadResponse.headers.get("link")).toBe(homeGetResponse.headers.get("link"));
    expect(await homeHeadResponse.text()).toBe("");

    for (const [doc, type] of [
      ["robots", "text/plain"],
      ["sitemap", "application/xml"],
    ] as const) {
      const response = await documentHead(
        new Request(`https://example.test/api/document?doc=${doc}`),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type") ?? "").toContain(type);
      expect(await response.text()).toBe("");
    }

    const markdown = await indexMdHead(new Request("https://example.test/index.md"));
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-type")).toContain("text/markdown");
    expect(await markdown.text()).toBe("");

    const llms = await llmsHead(new Request("https://example.test/llms"));
    expect(llms.status).toBe(200);
    expect(await llms.text()).toBe("");

    const llmsJson = await llmsJsonHead(new Request("https://example.test/llms/json"));
    expect(llmsJson.status).toBe(200);
    expect(await llmsJson.text()).toBe("");

    const missing = await notFoundHead(
      new Request("https://example.test/api/not-found?path=missing", {
        headers: { Accept: "text/html" },
      }),
    );
    expect(missing.status).toBe(404);
    expect(missing.headers.get("content-type")).toContain("text/html");
    expect(await missing.text()).toBe("");

    const mcp = mcpHead();
    expect(mcp.status).toBe(405);
    expect(mcp.headers.get("allow")).toBe("POST");
  });

  it("serves GET 405 and POST JSON-RPC on /mcp", async () => {
    const notAllowed = mcpGet();
    expect(notAllowed.status).toBe(405);
    expect(notAllowed.headers.get("allow")).toBe("POST");
    expect(notAllowed.headers.get("vary")).toBeNull();
    const response = await mcpPost(
      new Request("https://example.test/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    if (!isRecord(body)) throw new Error("Expected JSON-RPC object");
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBe(1);
  });

  it("negotiates markdown and HTML not-found recovery through the serverless fallback", async () => {
    const markdown = notFoundGet(
      new Request("https://example.test/api/not-found?path=missing-route", {
        headers: { Accept: "text/markdown" },
      }),
    );
    expect(markdown.status).toBe(404);
    expect(markdown.headers.get("content-type")).toContain("text/markdown");
    expect(markdown.headers.get("vary")).toBe("Accept");
    expect(markdown.headers.get("cache-control")).toBe("no-store");
    expect(await markdown.text()).toContain("`/missing-route` is not a path");
    const wildcard = notFoundGet(
      new Request("https://example.test/api/not-found?path=missing", {
        headers: { Accept: "*/*" },
      }),
    );
    expect(wildcard.status).toBe(404);
    expect(wildcard.headers.get("content-type")).toContain("text/markdown");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const html = notFoundGet(
        new Request("https://example.test/api/not-found?path=missing", {
          headers: { Accept: "text/html" },
        }),
      );
      expect(html.status).toBe(404);
      expect(html.headers.get("content-type")).toContain("text/html");
      expect(html.headers.get("x-frame-options")).toBe("DENY");
      expect(await html.text()).toContain("This page does not exist");
    }
    const unacceptable = notFoundGet(
      new Request("https://example.test/api/not-found?path=missing", {
        headers: { Accept: "application/pdf" },
      }),
    );
    expect(unacceptable.status).toBe(406);
    expect(unacceptable.headers.get("cache-control")).toBe("no-store");
    expect(unacceptable.headers.get("x-frame-options")).toBeNull();
    expect(await unacceptable.text()).toContain("Not Acceptable");
  });

  it("serves machine documents with content-revision validators and conditional 304", async () => {
    for (const [doc, type] of [
      ["sitemap", "application/xml"],
      ["openapi", "application/json"],
      ["agents", "text/markdown"],
      ["llms.txt", "text/plain"],
    ] as const) {
      const url = `https://example.test/api/document?doc=${encodeURIComponent(doc)}`;
      const first = await documentGet(new Request(url));
      expect(first.status).toBe(200);
      expect(first.headers.get("content-type") ?? "").toContain(type);
      const etag = first.headers.get("etag");
      expect(etag).toBeTruthy();
      expect(first.headers.get("last-modified")).toBeTruthy();
      const cached = await documentGet(
        new Request(url, { headers: { "If-None-Match": etag ?? "" } }),
      );
      expect(cached.status).toBe(304);
    }
  });

  it("serves every remaining machine document by name", async () => {
    for (const [doc, type] of [
      ["auth", "text/markdown"],
      ["api-catalog", "application/linkset+json"],
      ["ai-catalog", "application/json"],
      ["mcp-card", "application/json"],
      ["skills-index", "application/json"],
      ["skill", "text/markdown"],
    ] as const) {
      const response = await documentGet(
        new Request(`https://example.test/api/document?doc=${encodeURIComponent(doc)}`),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type") ?? "").toContain(type);
    }
  });

  it("keeps static machine routes free of global security headers and honors old per-route headers", async () => {
    const robots = await documentGet(new Request("https://example.test/api/document?doc=robots"));
    expect(robots.status).toBe(200);
    expect(robots.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(robots.headers.get("x-frame-options")).toBeNull();
    expect(robots.headers.get("content-security-policy-report-only")).toBeNull();
    expect(robots.headers.get("x-content-type-options")).toBeNull();
    const manifest = await documentGet(
      new Request("https://example.test/api/document?doc=manifest"),
    );
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get("x-frame-options")).toBeNull();
    expect(manifest.headers.get("x-content-type-options")).toBeNull();
    const health = await documentGet(new Request("https://example.test/api/document?doc=health"));
    expect(health.status).toBe(200);
    expect(health.headers.get("cache-control")).toContain("s-maxage=3600");
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.headers.get("x-frame-options")).toBeNull();
    const missing = await documentGet(new Request("https://example.test/api/document?doc=unknown"));
    expect(missing.status).toBe(404);
    for (const key of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const inherited = await documentGet(
        new Request(`https://example.test/api/document?doc=${key}`),
      );
      expect(inherited.status).toBe(404);
    }
  });

  it("keeps the Vercel routes, headers, and build commands aligned with static parity", () => {
    const config = parseJson(fs.readFileSync(path.join(siteDir, "vercel.json"), "utf8"));
    if (!isRecord(config) || !Array.isArray(config.routes)) throw new Error("Invalid vercel.json");
    expect(config.framework).toBe("vite");
    expect(config.outputDirectory).toBe("dist");
    expect(String(config.installCommand)).toBe("sh scripts/install-bun.sh bun@1.5.0");
    expect(String(config.buildCommand)).toContain("bun run build");
    const routes = config.routes.filter(isRecord);
    const expectedRoutes: ReadonlyArray<readonly [string, string]> = [
      ["/", "/api/home"],
      ["/index.md", "/api/index-md"],
      ["/llms", "/api/llms"],
      ["/llms/json", "/api/llms-json"],
      ["/mcp", "/api/mcp"],
      ["/sitemap\\.xml", "/api/document?doc=sitemap"],
      ["/openapi\\.json", "/api/document?doc=openapi"],
      ["/agents\\.md", "/api/document?doc=agents"],
      ["/auth\\.md", "/api/document?doc=auth"],
      ["/llms\\.txt", "/api/document?doc=llms.txt"],
      ["/robots\\.txt", "/api/document?doc=robots"],
      ["/site\\.webmanifest", "/api/document?doc=manifest"],
      ["/health", "/api/document?doc=health"],
      ["/\\.well-known/api-catalog", "/api/document?doc=api-catalog"],
      ["/\\.well-known/ai-catalog\\.json", "/api/document?doc=ai-catalog"],
      ["/\\.well-known/mcp/server-card\\.json", "/api/document?doc=mcp-card"],
      ["/\\.well-known/agent-skills/index\\.json", "/api/document?doc=skills-index"],
      ["/\\.well-known/agent-skills/read-pr-agent/SKILL\\.md", "/api/document?doc=skill"],
    ];
    for (const [src, dest] of expectedRoutes) {
      expect(routes.some((route) => route.src === src && route.dest === dest)).toBe(true);
    }
    const rootRoute = routes.find((route) => route.src === "/" && route.dest === "/api/home");
    expect(rootRoute).toBeDefined();
    expect(rootRoute?.has).toBeUndefined();
    const fallbackIndex = routes.findIndex((route) => route.dest === "/api/not-found?path=$1");
    const filesystemIndex = routes.findIndex((route) => route.handle === "filesystem");
    expect(fallbackIndex).toBeGreaterThan(filesystemIndex);
    expect(fallbackIndex).toBe(routes.length - 1);
    for (const [src, dest] of expectedRoutes) {
      const index = routes.findIndex((route) => route.src === src && route.dest === dest);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(filesystemIndex);
      expect(index).toBeLessThan(fallbackIndex);
    }
    expect(routes.some((route) => route.dest === "/404.html")).toBe(false);
    for (const route of routes) {
      const headers = isRecord(route.headers) ? route.headers : {};
      for (const key of Object.keys(headers)) {
        expect([
          "x-frame-options",
          "content-security-policy-report-only",
          "x-content-type-options",
        ]).not.toContain(key.toLowerCase());
      }
    }
    const headerOnly = routes.filter(
      (route) => "headers" in route && !("dest" in route) && !("status" in route),
    );
    expect(headerOnly.length).toBeGreaterThan(0);
    for (const route of headerOnly) {
      expect(route.continue).toBe(true);
      const index = routes.indexOf(route);
      expect(index).toBeLessThan(filesystemIndex);
      expect(index).toBeLessThan(fallbackIndex);
    }
    if (!isRecord(config.functions)) throw new Error("Missing Vercel functions config");
    const homeFunction = config.functions["api/home.ts"];
    expect(isRecord(homeFunction) && homeFunction.includeFiles).toBe(
      "{dist/index.html,.generated/content-revision.json}",
    );
    const documentFunction = config.functions["api/document.ts"];
    expect(isRecord(documentFunction) && documentFunction.includeFiles).toBe(
      ".generated/content-revision.json",
    );
    const indexMdFunction = config.functions["api/index-md.ts"];
    expect(isRecord(indexMdFunction) && indexMdFunction.includeFiles).toBe(
      ".generated/content-revision.json",
    );
    const notFoundFunction = config.functions["api/not-found.ts"];
    expect(isRecord(notFoundFunction) && notFoundFunction.includeFiles).toBe("dist/404.html");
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
