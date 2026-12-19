import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "bun:test";
import { GET as homeGet } from "../api/home.ts";
import { GET as indexMdGet } from "../api/index-md.ts";
import { GET as llmsGet } from "../api/llms.ts";
import { GET as llmsJsonGet } from "../api/llms-json.ts";
import { GET as mcpGet, POST as mcpPost } from "../api/mcp.ts";
import { GET as notFoundGet } from "../api/not-found.ts";
import { renderLlmsTxt } from "../lib/llmsKnowledge.ts";
import { revisionHashes, stableDocumentBodies } from "../lib/contentRevisionCheck.ts";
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

  it("keeps content-revision hashes in sync with the rendered documents", () => {
    const stamp = parseJson(fs.readFileSync(path.join(siteDir, "content-revision.json"), "utf8"));
    if (!isRecord(stamp)) throw new Error("Invalid content revision");
    const hashes = revisionHashes(stableDocumentBodies());
    for (const id of ["landing", "llms", "agents", "openapi", "sitemap"] as const) {
      const entry = stamp[id];
      if (!isRecord(entry)) throw new Error(`Missing ${id} revision`);
      expect(entry.hash).toBe(hashes[id]);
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
});

describe("Vercel API handlers", () => {
  it("negotiates markdown on / and serves HTML when HTML wins", async () => {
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
      expect(await html.text()).toContain('<div id="root">');
    }
    const markdownFirst = homeGet(
      new Request("https://example.test/", {
        headers: { Accept: "text/markdown;q=0.9, text/html;q=0.5" },
      }),
    );
    expect(markdownFirst.status).toBe(200);
    expect(markdownFirst.headers.get("content-type")).toContain("text/markdown");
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
    expect(text.headers.get("vary")).toBe("Origin");
    expect(llmsJsonGet(new Request("https://example.test/llms/json")).status).toBe(200);
    const json = llmsJsonGet(new Request("https://example.test/llms/json?query=self-host"));
    expect(json.headers.get("content-type")).toContain("application/json");
    const body: unknown = await json.json();
    if (!isRecord(body)) throw new Error("Expected JSON object");
    expect(body).toHaveProperty("query");
  });

  it("serves GET 405 and POST JSON-RPC on /mcp", async () => {
    const notAllowed = mcpGet();
    expect(notAllowed.status).toBe(405);
    expect(notAllowed.headers.get("allow")).toBe("POST");
    expect(notAllowed.headers.get("vary")).toBe("Origin");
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
      expect(await html.text()).toContain("404 Not Found");
    }
    const unacceptable = notFoundGet(
      new Request("https://example.test/api/not-found?path=missing", {
        headers: { Accept: "application/pdf" },
      }),
    );
    expect(unacceptable.status).toBe(406);
  });

  it("keeps the Vercel routes, headers, and build commands aligned with static parity", () => {
    const config = parseJson(fs.readFileSync(path.join(siteDir, "vercel.json"), "utf8"));
    if (!isRecord(config) || !Array.isArray(config.routes)) throw new Error("Invalid vercel.json");
    expect(config.framework).toBe("vite");
    expect(config.outputDirectory).toBe("dist");
    expect(String(config.installCommand)).toContain("bun@1.4.5-canary.20261218.1");
    expect(String(config.buildCommand)).toContain("bun run build");
    const routes = config.routes.filter(isRecord);
    const sources = routes
      .map((route) => route.src)
      .filter((src): src is string => typeof src === "string");
    expect(sources).toContain("/llms");
    expect(sources).toContain("/llms/json");
    expect(sources).toContain("/mcp");
    expect(sources).toContain("/index.md");
    expect(
      routes.some(
        (route) =>
          typeof route.dest === "string" &&
          route.dest.startsWith("/api/not-found") &&
          Array.isArray(route.has),
      ),
    ).toBe(true);
    const notFound = routes.find((route) => route.dest === "/404.html");
    expect(notFound?.status).toBe(404);
    const notFoundHeaders = isRecord(notFound?.headers) ? notFound.headers : {};
    expect(notFoundHeaders.vary).toBe("Accept");
    expect(notFoundHeaders["cache-control"]).toBe("no-store");
    const rootHeader = routes.find(
      (route) => route.src === "/" && isRecord(route.headers) && route.headers.vary === "Accept",
    );
    expect(rootHeader).toBeDefined();
    const headerOnly = routes.filter(
      (route) => "headers" in route && !("dest" in route) && !("status" in route),
    );
    expect(headerOnly.length).toBeGreaterThan(0);
    for (const route of headerOnly) {
      expect(route.continue).toBe(true);
    }
    if (!isRecord(config.functions)) throw new Error("Missing Vercel functions config");
    const homeFunction = config.functions["api/home.ts"];
    expect(isRecord(homeFunction) && homeFunction.includeFiles).toBe("dist/index.html");
  });
});
