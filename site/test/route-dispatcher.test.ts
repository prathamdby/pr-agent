import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "bun:test";
import * as documentApi from "../api/document.ts";
import * as homeApi from "../api/home.ts";
import * as indexMdApi from "../api/index-md.ts";
import * as llmsJsonApi from "../api/llms-json.ts";
import * as llmsApi from "../api/llms.ts";
import * as mcpApi from "../api/mcp.ts";
import * as notFoundApi from "../api/not-found.ts";
import { API_CATALOG_CONTENT_TYPE } from "../lib/agentDiscovery.ts";
import { FETCH_MARKDOWN_LANGUAGES } from "../lib/content.ts";
import { entityTag, httpDate, type ContentRevisionManifest } from "../lib/contentRevision.ts";
import {
  getContentRevisionManifest,
  resetContentRevisionStore,
  setContentRevisionErrorForTest,
  setContentRevisionManifestForTest,
} from "../lib/contentRevisionStore.ts";
import { handleSiteRequest } from "../lib/routeDispatcher.ts";
import { SITE_ROUTES, STATIC_EMITTED_ROUTES, type HtmlDocuments } from "../lib/routeManifest.ts";
import { SITE_ORIGIN } from "../lib/site.ts";
import { builtHtmlDocuments } from "../lib/staticHtml.ts";

const siteDir = fileURLToPath(new URL("..", import.meta.url));
const distDir = path.join(siteDir, "dist");

const LANDING_CACHE = "public, max-age=0, s-maxage=600, stale-while-revalidate=86400";
const DOCUMENT_CACHE = "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400";
const MANIFEST_CACHE = "public, max-age=86400, stale-while-revalidate=604800";
const QUERY_CACHE = "public, max-age=300";

const DISCOVERY_LINKS =
  '</.well-known/api-catalog>; rel="api-catalog"; type="application/linkset+json", </.well-known/ai-catalog.json>; rel="ai-catalog"; type="application/json"';
const HTML_LINKS = `</index.md>; rel="alternate"; type="text/markdown", </llms.txt>; rel="describedby", ${DISCOVERY_LINKS}`;
const MARKDOWN_LINKS = `</llms.txt>; rel="describedby", ${DISCOVERY_LINKS}`;
const LANDING_MARKDOWN_LINKS = `</>; rel="canonical", ${MARKDOWN_LINKS}`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function headerEntries(headers: Headers) {
  return [...headers.entries()].toSorted(([a], [b]) => a.localeCompare(b));
}

function normalizeCspNonce(entries: Array<[string, string]>) {
  return entries.map(([key, value]) =>
    key === "content-security-policy"
      ? [key, value.replace(/'nonce-[A-Za-z0-9+/=]+'/g, "'nonce-<NONCE>'")]
      : [key, value],
  );
}

function requestFor(pathname: string, init?: RequestInit) {
  return new Request(`https://example.test${pathname}`, init);
}

function postMcp(
  docs: HtmlDocuments,
  body: BodyInit | null,
  extraHeaders?: Record<string, string>,
) {
  return handleSiteRequest(
    requestFor("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...extraHeaders },
      body,
    }),
    docs,
  );
}

afterEach(() => {
  resetContentRevisionStore();
});

describe("route dispatcher HTTP contract", () => {
  const docs = builtHtmlDocuments();

  it("enforces exact representation headers, cache policies, Link headers, and security scope", async () => {
    const htmlHome = await handleSiteRequest(
      requestFor("/", { headers: { Accept: "text/html" } }),
      docs,
    );
    expect(htmlHome.status).toBe(200);
    expect(htmlHome.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(htmlHome.headers.get("cache-control")).toBe(LANDING_CACHE);
    expect(htmlHome.headers.get("vary")).toBe("Accept");
    expect(htmlHome.headers.get("link")).toBe(HTML_LINKS);
    expect(htmlHome.headers.get("x-frame-options")).toBe("DENY");
    expect(htmlHome.headers.get("x-content-type-options")).toBe("nosniff");
    expect(htmlHome.headers.get("content-security-policy-report-only")).toBeNull();
    expect(htmlHome.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(htmlHome.headers.get("content-security-policy")).toMatch(
      /script-src 'self' 'nonce-[A-Za-z0-9+/=]+'/,
    );
    expect(await htmlHome.text()).toContain('<div id="root">');

    const mdHome = await handleSiteRequest(
      requestFor("/", { headers: { Accept: "text/markdown" } }),
      docs,
    );
    expect(mdHome.status).toBe(200);
    expect(mdHome.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(mdHome.headers.get("cache-control")).toBe(LANDING_CACHE);
    expect(mdHome.headers.get("vary")).toBe("Accept, Accept-Language");
    expect(mdHome.headers.get("link")).toBe(LANDING_MARKDOWN_LINKS);
    expect(mdHome.headers.get("x-frame-options")).toBeNull();
    expect(mdHome.headers.get("content-security-policy")).toBeNull();
    expect(mdHome.headers.get("content-security-policy-report-only")).toBeNull();

    const indexMd = await handleSiteRequest(
      requestFor("/index.md", { headers: { Accept: "application/pdf" } }),
      docs,
    );
    expect(indexMd.status).toBe(200);
    expect(indexMd.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(indexMd.headers.get("cache-control")).toBe(LANDING_CACHE);
    expect(indexMd.headers.get("vary")).toBe("Accept-Language");
    expect(indexMd.headers.get("link")).toBe(LANDING_MARKDOWN_LINKS);

    const agents = await handleSiteRequest(requestFor("/agents.md"), docs);
    expect(agents.status).toBe(200);
    expect(agents.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(agents.headers.get("cache-control")).toBe(DOCUMENT_CACHE);
    expect(agents.headers.get("link")).toBe(MARKDOWN_LINKS);
    expect(agents.headers.get("link")).not.toContain('rel="canonical"');

    const llmsTxt = await handleSiteRequest(requestFor("/llms.txt"), docs);
    expect(llmsTxt.status).toBe(200);
    expect(llmsTxt.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(llmsTxt.headers.get("cache-control")).toBe(DOCUMENT_CACHE);
    expect(llmsTxt.headers.get("link")).toBeNull();

    const openapi = await handleSiteRequest(requestFor("/openapi.json"), docs);
    expect(openapi.status).toBe(200);
    expect(openapi.headers.get("content-type")).toBe("application/json");
    expect(openapi.headers.get("cache-control")).toBe(DOCUMENT_CACHE);
    expect(openapi.headers.get("link")).toBeNull();

    const sitemap = await handleSiteRequest(requestFor("/sitemap.xml"), docs);
    expect(sitemap.status).toBe(200);
    expect(sitemap.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect(sitemap.headers.get("cache-control")).toBeNull();
    const sitemap304 = await handleSiteRequest(
      requestFor("/sitemap.xml", {
        headers: { "If-None-Match": sitemap.headers.get("etag") ?? "" },
      }),
      docs,
    );
    expect(sitemap304.status).toBe(304);
    expect(sitemap304.headers.get("content-type")).toBe("application/xml; charset=utf-8");

    const robots = await handleSiteRequest(requestFor("/robots.txt"), docs);
    expect(robots.status).toBe(200);
    expect(robots.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(robots.headers.get("cache-control")).toBeNull();
    expect(robots.headers.get("x-frame-options")).toBeNull();
    expect(robots.headers.get("x-content-type-options")).toBeNull();
    expect(robots.headers.get("content-security-policy")).toBeNull();
    expect(robots.headers.get("content-security-policy-report-only")).toBeNull();

    const webmanifest = await handleSiteRequest(requestFor("/site.webmanifest"), docs);
    expect(webmanifest.status).toBe(200);
    expect(webmanifest.headers.get("content-type")).toBe(
      "application/manifest+json; charset=utf-8",
    );
    expect(webmanifest.headers.get("cache-control")).toBe(MANIFEST_CACHE);
    expect(webmanifest.headers.get("x-frame-options")).toBeNull();
    expect(webmanifest.headers.get("x-content-type-options")).toBeNull();

    const apiCatalog = await handleSiteRequest(requestFor("/.well-known/api-catalog"), docs);
    expect(apiCatalog.status).toBe(200);
    expect(apiCatalog.headers.get("content-type")).toBe(API_CATALOG_CONTENT_TYPE);
    expect(apiCatalog.headers.get("cache-control")).toBe(DOCUMENT_CACHE);

    const aiCatalog = await handleSiteRequest(requestFor("/.well-known/ai-catalog.json"), docs);
    expect(aiCatalog.status).toBe(200);
    expect(aiCatalog.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(aiCatalog.headers.get("access-control-allow-origin")).toBe("*");
    expect(aiCatalog.headers.get("cache-control")).toBe(DOCUMENT_CACHE);

    for (const [pathname, contentType] of [
      ["/auth.md", "text/markdown; charset=utf-8"],
      ["/health", "application/json; charset=utf-8"],
      ["/.well-known/mcp/server-card.json", "application/json; charset=utf-8"],
      ["/.well-known/agent-skills/index.json", "application/json; charset=utf-8"],
      ["/.well-known/agent-skills/read-pr-agent/SKILL.md", "text/markdown; charset=utf-8"],
    ] as const) {
      const response = await handleSiteRequest(requestFor(pathname), docs);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(contentType);
      expect(response.headers.get("cache-control")).toBe(DOCUMENT_CACHE);
      expect(response.headers.get("x-frame-options")).toBeNull();
    }

    const llmsText = await handleSiteRequest(requestFor("/llms?query=deploy"), docs);
    expect(llmsText.status).toBe(200);
    expect(llmsText.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(llmsText.headers.get("cache-control")).toBe(QUERY_CACHE);
    expect(llmsText.headers.get("vary")).toBeNull();

    const llmsJson = await handleSiteRequest(requestFor("/llms/json?query=self-host"), docs);
    expect(llmsJson.status).toBe(200);
    expect(llmsJson.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(llmsJson.headers.get("cache-control")).toBe(QUERY_CACHE);
    expect(llmsJson.headers.get("vary")).toBeNull();
    const jsonPayload: unknown = await llmsJson.json();
    expect(isRecord(jsonPayload) && jsonPayload.query).toBe("self-host");
  });

  it("negotiates Accept, Accept-Language, and recovery representations accurately", async () => {
    for (const [accept, expected] of [
      [null, "text/html"],
      ["*/*", "text/html"],
      ["text/html, text/markdown", "text/html"],
      ["text/markdown;q=0.9, text/html;q=0.5", "text/markdown"],
      ["text/markdown;q=0, text/html", "text/html"],
      ["text/*;q=0.5, text/markdown;q=0.5", "text/markdown"],
    ] as const) {
      const headers: HeadersInit = accept === null ? {} : { Accept: accept };
      const response = await handleSiteRequest(requestFor("/", { headers }), docs);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain(expected);
    }

    const home406 = await handleSiteRequest(
      requestFor("/", { headers: { Accept: "application/pdf" } }),
      docs,
    );
    expect(home406.status).toBe(406);
    expect(home406.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(home406.headers.get("cache-control")).toBe("no-store");
    expect(home406.headers.get("vary")).toBe("Accept");
    expect(home406.headers.get("x-content-type-options")).toBe("nosniff");
    expect(home406.headers.get("x-frame-options")).toBeNull();
    expect(await home406.text()).toBe("Not Acceptable\n\nAvailable: text/html, text/markdown\n");

    for (const language of FETCH_MARKDOWN_LANGUAGES) {
      const homeMd = await handleSiteRequest(
        requestFor("/", { headers: { Accept: "text/markdown", "Accept-Language": language } }),
        docs,
      );
      const indexMd = await handleSiteRequest(
        requestFor("/index.md", { headers: { "Accept-Language": language } }),
        docs,
      );
      expect(homeMd.headers.get("etag")).toBe(indexMd.headers.get("etag"));
      expect(await homeMd.text()).toContain(`\`\`\`${language}\n`);
    }

    const aliasGo = await handleSiteRequest(
      requestFor("/index.md", { headers: { "Accept-Language": "en-US, golang" } }),
      docs,
    );
    expect(await aliasGo.text()).toContain("```go\n");
    const aliasShell = await handleSiteRequest(
      requestFor("/index.md", { headers: { "Accept-Language": "shell" } }),
      docs,
    );
    expect(await aliasShell.text()).toContain("```bash\n");
    const weighted = await handleSiteRequest(
      requestFor("/index.md", { headers: { "Accept-Language": "python;q=0.5, ruby;q=0.9" } }),
      docs,
    );
    expect(await weighted.text()).toContain("```ruby\n");
    const excluded = await handleSiteRequest(
      requestFor("/index.md", { headers: { "Accept-Language": "typescript;q=0" } }),
      docs,
    );
    expect(await excluded.text()).toContain("```javascript\n");

    const md404 = await handleSiteRequest(requestFor("/missing-route"), docs);
    expect(md404.status).toBe(404);
    expect(md404.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(md404.headers.get("cache-control")).toBe("no-store");
    expect(md404.headers.get("vary")).toBe("Accept");
    expect(md404.headers.get("link")).toBe(MARKDOWN_LINKS);
    expect(md404.headers.get("x-frame-options")).toBeNull();
    expect(await md404.text()).toContain("`/missing-route` is not a path");

    const html404 = await handleSiteRequest(
      requestFor("/missing-route", { headers: { Accept: "text/html" } }),
      docs,
    );
    expect(html404.status).toBe(404);
    expect(html404.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(html404.headers.get("cache-control")).toBe("no-store");
    expect(html404.headers.get("vary")).toBe("Accept");
    expect(html404.headers.get("link")).toBe(HTML_LINKS);
    expect(html404.headers.get("x-frame-options")).toBe("DENY");
    expect(await html404.text()).toContain("This page does not exist");

    const notFound406 = await handleSiteRequest(
      requestFor("/missing-route", { headers: { Accept: "application/pdf" } }),
      docs,
    );
    expect(notFound406.status).toBe(406);
    expect(await notFound406.text()).toBe(
      "Not Acceptable\n\nAvailable: text/markdown, text/html\n",
    );
  });

  it("invalidates HTML ETag when rendered assets change while Markdown stays unchanged", async () => {
    const baseManifest = getContentRevisionManifest();
    const oldHtmlHash = "a".repeat(64);
    const newHtmlHash = "b".repeat(64);

    const updatedManifest: ContentRevisionManifest = {
      ...baseManifest,
      landingHtml: {
        hash: newHtmlHash,
        revisedAt: baseManifest.landing.revisedAt,
      },
    };
    setContentRevisionManifestForTest(updatedManifest);

    const updatedHtml =
      '<!doctype html><html lang="en"><head><link rel="stylesheet" href="/assets/index-NEW.css"/></head><body><div id="root"></div></body></html>';
    const customDocs: HtmlDocuments = {
      index: updatedHtml,
      notFound: null,
    };

    const stale = await handleSiteRequest(
      requestFor("/", {
        headers: {
          Accept: "text/html",
          "If-None-Match": entityTag(oldHtmlHash),
          "If-Modified-Since": httpDate(updatedManifest.landing.revisedAt),
        },
      }),
      customDocs,
    );
    expect(stale.status).toBe(200);
    expect(stale.headers.get("etag")).toBe(entityTag(newHtmlHash));
    expect(await stale.text()).toContain("/assets/index-NEW.css");

    const fresh = await handleSiteRequest(
      requestFor("/", {
        headers: {
          Accept: "text/html",
          "If-None-Match": entityTag(newHtmlHash),
        },
      }),
      customDocs,
    );
    expect(fresh.status).toBe(304);

    const markdown = await handleSiteRequest(
      requestFor("/", {
        headers: {
          Accept: "text/markdown",
          "If-None-Match": entityTag(baseManifest.landing.hash, "typescript"),
        },
      }),
      customDocs,
    );
    expect(markdown.status).toBe(304);
  });

  it("applies skipHtmlConditional only to home HTML requests", async () => {
    const htmlHome = await handleSiteRequest(
      requestFor("/", { headers: { Accept: "text/html" } }),
      docs,
    );
    const htmlEtag = htmlHome.headers.get("etag") ?? "";
    const htmlLastModified = htmlHome.headers.get("last-modified") ?? "";
    expect(htmlEtag.length).toBeGreaterThan(0);

    const htmlConditionalDefault = await handleSiteRequest(
      requestFor("/", {
        headers: {
          Accept: "text/html",
          "If-None-Match": htmlEtag,
          "If-Modified-Since": htmlLastModified,
        },
      }),
      docs,
    );
    expect(htmlConditionalDefault.status).toBe(304);

    const htmlConditionalSkipped = await handleSiteRequest(
      requestFor("/", {
        headers: {
          Accept: "text/html",
          "If-None-Match": htmlEtag,
          "If-Modified-Since": htmlLastModified,
        },
      }),
      docs,
      { skipHtmlConditional: true },
    );
    expect(htmlConditionalSkipped.status).toBe(200);

    const mdHome = await handleSiteRequest(
      requestFor("/", { headers: { Accept: "text/markdown" } }),
      docs,
    );
    const mdEtag = mdHome.headers.get("etag") ?? "";
    const mdLastModified = mdHome.headers.get("last-modified") ?? "";
    const mdConditional = await handleSiteRequest(
      requestFor("/", {
        headers: {
          Accept: "text/markdown",
          "If-None-Match": mdEtag,
          "If-Modified-Since": mdLastModified,
        },
      }),
      docs,
      { skipHtmlConditional: true },
    );
    expect(mdConditional.status).toBe(304);

    const indexMd = await handleSiteRequest(requestFor("/index.md"), docs);
    const indexMdEtag = indexMd.headers.get("etag") ?? "";
    const indexMdConditional = await handleSiteRequest(
      requestFor("/index.md", {
        headers: { "If-None-Match": indexMdEtag },
      }),
      docs,
      { skipHtmlConditional: true },
    );
    expect(indexMdConditional.status).toBe(304);
  });

  it("mirrors GET status and headers with empty bodies for real HEAD requests across every route and error", async () => {
    for (const route of SITE_ROUTES) {
      const headers: HeadersInit = route.pathname === "/" ? { Accept: "text/html" } : {};
      const getResponse = await handleSiteRequest(
        requestFor(route.pathname, { method: "GET", headers }),
        docs,
      );
      const headResponse = await handleSiteRequest(
        requestFor(route.pathname, { method: "HEAD", headers }),
        docs,
      );
      expect(headResponse.status).toBe(getResponse.status);
      expect(normalizeCspNonce(headerEntries(headResponse.headers))).toEqual(
        normalizeCspNonce(headerEntries(getResponse.headers)),
      );
      expect(await headResponse.text()).toBe("");
    }

    const mdGet = await handleSiteRequest(
      requestFor("/", { method: "GET", headers: { Accept: "text/markdown" } }),
      docs,
    );
    const mdHead = await handleSiteRequest(
      requestFor("/", { method: "HEAD", headers: { Accept: "text/markdown" } }),
      docs,
    );
    expect(mdHead.status).toBe(200);
    expect(headerEntries(mdHead.headers)).toEqual(headerEntries(mdGet.headers));
    expect(await mdHead.text()).toBe("");

    const etag = mdGet.headers.get("etag") ?? "";
    const head304 = await handleSiteRequest(
      requestFor("/", {
        method: "HEAD",
        headers: { Accept: "text/markdown", "If-None-Match": etag },
      }),
      docs,
    );
    expect(head304.status).toBe(304);
    expect(await head304.text()).toBe("");

    const head406 = await handleSiteRequest(
      requestFor("/", { method: "HEAD", headers: { Accept: "application/pdf" } }),
      docs,
    );
    expect(head406.status).toBe(406);
    expect(await head406.text()).toBe("");

    const head404Html = await handleSiteRequest(
      requestFor("/missing", { method: "HEAD", headers: { Accept: "text/html" } }),
      docs,
    );
    expect(head404Html.status).toBe(404);
    expect(head404Html.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await head404Html.text()).toBe("");

    const head307 = await handleSiteRequest(
      requestFor("/", { method: "HEAD", headers: { Accept: "text/html" } }),
      { index: null, notFound: null },
    );
    expect(head307.status).toBe(307);
    expect(head307.headers.get("location")).toBe("https://example.test/index.html");
    expect(await head307.text()).toBe("");
  });

  it("returns 405 with Allow and no-store for unsupported methods without reading bodies", async () => {
    for (const pathname of ["/", "/index.md", "/llms", "/robots.txt", "/missing"]) {
      const response = await handleSiteRequest(
        requestFor(pathname, { method: "POST", body: "ignored" }),
        docs,
      );
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET, HEAD");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }

    const mcpGet = await handleSiteRequest(requestFor("/mcp", { method: "GET" }), docs);
    const mcpHead = await handleSiteRequest(requestFor("/mcp", { method: "HEAD" }), docs);
    expect(mcpGet.status).toBe(405);
    expect(mcpGet.headers.get("allow")).toBe("POST");
    expect(mcpGet.headers.get("cache-control")).toBe("no-store");
    expect(mcpGet.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await mcpGet.text()).toContain("method_not_allowed");
    expect(mcpHead.status).toBe(405);
    expect(headerEntries(mcpHead.headers)).toEqual(headerEntries(mcpGet.headers));
    expect(await mcpHead.text()).toBe("");
  });

  it("handles MCP JSON-RPC methods, notifications, malformed input, and 64 KiB caps", async () => {
    const init = await postMcp(
      docs,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      }),
    );
    expect(init.status).toBe(200);
    const initJson: unknown = await init.json();
    expect(isRecord(initJson) && isRecord(initJson.result)).toBe(true);

    const ping = await postMcp(docs, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }));
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({ jsonrpc: "2.0", id: 2, result: {} });

    const toolsList = await postMcp(
      docs,
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    );
    expect(toolsList.status).toBe(200);
    const toolsJson: unknown = await toolsList.json();
    expect(
      isRecord(toolsJson) && isRecord(toolsJson.result) && Array.isArray(toolsJson.result.tools),
    ).toBe(true);

    const toolCall = await postMcp(
      docs,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "query_pr_agent", arguments: { query: "docker" } },
      }),
    );
    expect(toolCall.status).toBe(200);
    expect(await toolCall.text()).toContain("Docker");

    const notification = await postMcp(
      docs,
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    );
    expect(notification.status).toBe(202);
    expect(notification.headers.get("cache-control")).toBe("no-store");
    expect(await notification.text()).toBe("");

    const malformed = await postMcp(docs, "{not-json");
    expect(malformed.status).toBe(400);

    const declaredOversize = await postMcp(docs, "{}", {
      "Content-Length": String(64 * 1024 + 1),
    });
    expect(declaredOversize.status).toBe(400);

    const hugeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64 * 1024 + 16));
        controller.close();
      },
    });
    const streamedOversize = await postMcp(docs, hugeStream);
    expect(streamedOversize.status).toBe(400);
  });

  it("handles missing HTML fallbacks cleanly without reading content revisions", async () => {
    setContentRevisionErrorForTest(new Error("must not read content revisions"));
    const throwingDocs: HtmlDocuments = {
      index: () => null,
      notFound: () => null,
    };

    const redirectHome = await handleSiteRequest(
      requestFor("/", { headers: { Accept: "text/html" } }),
      throwingDocs,
    );
    expect(redirectHome.status).toBe(307);
    expect(redirectHome.headers.get("location")).toBe("https://example.test/index.html");

    const inline404 = await handleSiteRequest(
      requestFor("/missing", { headers: { Accept: "text/html" } }),
      throwingDocs,
    );
    expect(inline404.status).toBe(404);
    expect(inline404.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(inline404.headers.get("x-frame-options")).toBe("DENY");
    const html = await inline404.text();
    expect(html).toContain("404 Not Found");
    expect(html).toContain('name="robots" content="noindex, follow"');
    expect(html).not.toContain("canonical");

    const unreachableDocs: HtmlDocuments = {
      index: () => {
        throw new Error("should not read index.html");
      },
      notFound: () => {
        throw new Error("should not read 404.html");
      },
    };
    const md404 = await handleSiteRequest(
      requestFor("/missing", { headers: { Accept: "text/markdown" } }),
      unreachableDocs,
    );
    expect(md404.status).toBe(404);
    const home406 = await handleSiteRequest(
      requestFor("/", { headers: { Accept: "application/pdf" } }),
      unreachableDocs,
    );
    expect(home406.status).toBe(406);
  });

  it("matches every statically emitted machine file byte-for-byte with its default runtime response", async () => {
    for (const route of STATIC_EMITTED_ROUTES) {
      const staticBytes = fs.readFileSync(
        path.join(distDir, route.staticEmission.relativePath),
        "utf8",
      );
      const runtimeResponse = await handleSiteRequest(requestFor(route.pathname), docs);
      expect(runtimeResponse.status).toBe(200);
      expect(await runtimeResponse.text()).toBe(staticBytes);
    }
  });
});

describe("Vercel thin adapters", () => {
  it("forwards fixed routes, document queries, encoded recovery paths, and rejects unknown or prototype keys", async () => {
    const home = await homeApi.GET(requestFor("/", { headers: { Accept: "text/html" } }));
    expect(home.status).toBe(200);
    const homeHead = await homeApi.HEAD(
      requestFor("/", { method: "HEAD", headers: { Accept: "text/html" } }),
    );
    expect(homeHead.status).toBe(200);
    expect(await homeHead.text()).toBe("");

    const indexMd = await indexMdApi.GET(
      requestFor("/index.md", { headers: { "Accept-Language": "python" } }),
    );
    expect(indexMd.status).toBe(200);
    expect(await indexMd.text()).toContain("```python\n");

    const llms = await llmsApi.GET(requestFor("/llms?query=deploy"));
    expect(llms.status).toBe(200);
    const llmsJson = await llmsJsonApi.GET(requestFor("/llms/json?query=deploy"));
    expect(llmsJson.status).toBe(200);

    const mcpHead = await mcpApi.HEAD(requestFor("/mcp", { method: "HEAD" }));
    expect(mcpHead.status).toBe(405);
    expect(mcpHead.headers.get("allow")).toBe("POST");
    expect(await mcpHead.text()).toBe("");
    const mcpPost = await mcpApi.POST(
      requestFor("/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
      }),
    );
    expect(mcpPost.status).toBe(200);

    const robots = await documentApi.GET(requestFor("/api/document?doc=robots"));
    expect(robots.status).toBe(200);
    expect(await robots.text()).toContain(`Sitemap: ${SITE_ORIGIN}/sitemap.xml`);

    for (const badKey of ["unknown", "constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const response = await documentApi.GET(requestFor(`/api/document?doc=${badKey}`));
      expect(response.status).toBe(404);
    }

    const encodedBacktick = await notFoundApi.GET(
      requestFor("/api/not-found?path=a%60b", { headers: { Accept: "text/markdown" } }),
    );
    expect(encodedBacktick.status).toBe(404);
    expect(await encodedBacktick.text()).toContain("`/a%60b`");

    const encodedSlash = await notFoundApi.GET(
      requestFor("/api/not-found?path=a%2Fb", { headers: { Accept: "text/markdown" } }),
    );
    expect(encodedSlash.status).toBe(404);
    expect(await encodedSlash.text()).toContain("`/a%2Fb`");

    const doubleEncoded = await notFoundApi.GET(
      requestFor("/api/not-found?path=a%252Fb", { headers: { Accept: "text/markdown" } }),
    );
    expect(doubleEncoded.status).toBe(404);
    expect(await doubleEncoded.text()).toContain("`/a%252Fb`");

    const repeatedParam = await notFoundApi.GET(
      requestFor("/api/not-found?path=missing-route&path=wrong", {
        headers: { Accept: "text/markdown" },
      }),
    );
    expect(repeatedParam.status).toBe(404);
    expect(await repeatedParam.text()).toContain("`/missing-route`");

    const spoofedPublic = await notFoundApi.GET(
      requestFor("/api/not-found?path=robots.txt", { headers: { Accept: "text/markdown" } }),
    );
    expect(spoofedPublic.status).toBe(404);
  });
});
