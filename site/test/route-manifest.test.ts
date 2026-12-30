import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "bun:test";
import {
  renderAgentSkillsIndex,
  renderAiCatalog,
  renderMcpServerCard,
  renderReadPrAgentSkill,
  skillDigest,
} from "../lib/agentDiscovery.ts";
import { AGENT_RESOURCES, renderSetupPrompt } from "../lib/agentResources.ts";
import { renderOpenApiDocument } from "../lib/openapi.ts";
import {
  buildSiteRouteMap,
  FALLBACK_ROUTE,
  pathnameOf,
  SITE_ROUTES,
  SITE_ROUTES_BY_PATH,
  STATIC_EMITTED_ROUTES,
} from "../lib/routeManifest.ts";
import { SITE_ORIGIN } from "../lib/site.ts";
import { renderWebMcpScript } from "../lib/webMcp.ts";
import {
  buildVercelConfig,
  checkVercelConfig,
  renderVercelConfig,
} from "../scripts/generate-vercel-config.mjs";

const siteDir = fileURLToPath(new URL("..", import.meta.url));
const distDir = path.join(siteDir, "dist");

const EXPECTED_PUBLIC_PATHS = [
  "/",
  "/index.md",
  "/llms",
  "/llms/json",
  "/mcp",
  "/robots.txt",
  "/sitemap.xml",
  "/openapi.json",
  "/agents.md",
  "/auth.md",
  "/llms.txt",
  "/health",
  "/site.webmanifest",
  "/.well-known/api-catalog",
  "/.well-known/ai-catalog.json",
  "/.well-known/mcp/server-card.json",
  "/.well-known/agent-skills/index.json",
  "/.well-known/agent-skills/read-pr-agent/SKILL.md",
] as const;

const EXPECTED_STATIC_FILES = [
  "index.md",
  "robots.txt",
  "sitemap.xml",
  "openapi.json",
  "agents.md",
  "auth.md",
  "llms.txt",
  "health",
  "site.webmanifest",
  ".well-known/api-catalog",
  ".well-known/ai-catalog.json",
  ".well-known/mcp/server-card.json",
  ".well-known/agent-skills/index.json",
  ".well-known/agent-skills/read-pr-agent/SKILL.md",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("site route manifest", () => {
  it("declares the exact 18 public paths, 14 emitted machine files, and one fallback", () => {
    expect(SITE_ROUTES).toHaveLength(18);
    expect(SITE_ROUTES_BY_PATH.size).toBe(18);
    expect(SITE_ROUTES.map((route) => route.pathname)).toEqual([...EXPECTED_PUBLIC_PATHS]);

    expect(STATIC_EMITTED_ROUTES).toHaveLength(14);
    expect(STATIC_EMITTED_ROUTES.map((route) => route.staticEmission.relativePath)).toEqual([
      ...EXPECTED_STATIC_FILES,
    ]);

    expect(FALLBACK_ROUTE.id).toBe("not-found");
    expect(FALLBACK_ROUTE.methods).toEqual(["GET", "HEAD"]);

    for (const nonStatic of ["/", "/llms", "/llms/json", "/mcp"]) {
      expect(SITE_ROUTES_BY_PATH.get(nonStatic)?.staticEmission).toBeNull();
    }

    expect(SITE_ROUTES_BY_PATH.get("/site.webmanifest")?.resource).toBeNull();
    const discoveryRoutes = SITE_ROUTES.filter((route) => route.resource !== null);
    expect(discoveryRoutes).toHaveLength(AGENT_RESOURCES.length);
  });

  it("separates query templates from pathname identity and never publishes internal paths", () => {
    expect(pathnameOf("/llms?query=")).toBe("/llms");
    expect(pathnameOf("/llms/json?query=")).toBe("/llms/json");
    for (const route of SITE_ROUTES) {
      expect(route.pathname.startsWith("/api")).toBe(false);
      expect(route.pathname).not.toContain("?");
      expect(route.pathname).not.toContain(".generated");
    }
  });

  it("rejects duplicate pathnames and inconsistent manifest entries", () => {
    const first = SITE_ROUTES[0];
    if (first === undefined) {
      throw new Error("Expected at least one route");
    }
    expect(() => buildSiteRouteMap([...SITE_ROUTES, first])).toThrow(/Duplicate route pathname/);

    expect(() =>
      buildSiteRouteMap([
        ...SITE_ROUTES,
        {
          ...first,
          id: "bad-query-path",
          pathname: "/bad?query=1",
          resource: null,
        },
      ]),
    ).toThrow(/Invalid route pathname/);

    expect(() =>
      buildSiteRouteMap([
        ...SITE_ROUTES,
        {
          ...first,
          id: "bad-static-escape",
          pathname: "/escape",
          resource: null,
          staticEmission: { relativePath: "../escape", render: () => "x" },
        },
      ]),
    ).toThrow(/Invalid static emission path/);

    expect(() =>
      buildSiteRouteMap([
        ...SITE_ROUTES,
        {
          ...first,
          id: "missing-doc-key",
          pathname: "/extra-doc",
          kind: "document",
          resource: null,
          staticEmission: null,
        },
      ]),
    ).toThrow(/missing docKey/);

    expect(() => buildSiteRouteMap(SITE_ROUTES.slice(1))).toThrow(/missing from route manifest/);
  });
});

describe("generated Vercel deployment configuration", () => {
  it("matches committed site/vercel.json deterministically and detects planted drift", () => {
    const committedPath = path.join(siteDir, "vercel.json");
    expect(checkVercelConfig(committedPath)).toEqual({ ok: true, reason: null });
    expect(renderVercelConfig()).toBe(renderVercelConfig());

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-agent-vercel-drift-"));
    try {
      const fixturePath = path.join(tempDir, "vercel.json");
      const mutated = { ...buildVercelConfig(), outputDirectory: "wrong" };
      const mutatedText = `${JSON.stringify(mutated, null, 2)}\n`;
      fs.writeFileSync(fixturePath, mutatedText, "utf8");

      const drift = checkVercelConfig(fixturePath);
      expect(drift.ok).toBe(false);
      expect(drift.reason ?? "").toContain("bun run --cwd site emit:vercel");
      expect(fs.readFileSync(fixturePath, "utf8")).toBe(mutatedText);

      const missingPath = path.join(tempDir, "missing.json");
      const missing = checkVercelConfig(missingPath);
      expect(missing.ok).toBe(false);
      expect(missing.reason ?? "").toContain("Missing");

      const malformedPath = path.join(tempDir, "malformed.json");
      fs.writeFileSync(malformedPath, "{", "utf8");
      const malformed = checkVercelConfig(malformedPath);
      expect(malformed.ok).toBe(false);
      expect(malformed.reason ?? "").toContain("Malformed JSON");
      expect(fs.readFileSync(malformedPath, "utf8")).toBe("{");
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("orders asset headers, anchored public routes, direct API blocking, filesystem, and fallback", () => {
    const config = buildVercelConfig();
    expect(config.framework).toBe("vite");
    expect(config.outputDirectory).toBe("dist");
    expect(config.installCommand).toBe("sh scripts/install-bun.sh bun@1.5.0");
    expect(config.buildCommand).toBe("/tmp/pr-agent-bun/bin/bun run build");

    const routes = config.routes;
    const filesystemIndex = routes.findIndex(
      (route) => "handle" in route && route.handle === "filesystem",
    );
    const directApiIndex = routes.findIndex(
      (route) => "src" in route && route.src === "^/(api(?:/.*)?)$",
    );
    const fallbackIndex = routes.findIndex((route) => "src" in route && route.src === "^/(.*)$");

    expect(filesystemIndex).toBeGreaterThan(0);
    expect(directApiIndex).toBe(filesystemIndex - 1);
    expect(fallbackIndex).toBe(routes.length - 1);
    expect(fallbackIndex).toBe(filesystemIndex + 1);

    const headerOnly = routes.filter(
      (route) => "headers" in route && !("dest" in route) && !("handle" in route),
    );
    expect(headerOnly).toHaveLength(4);
    for (const route of headerOnly) {
      expect("continue" in route && route.continue).toBe(true);
      expect(routes.indexOf(route)).toBeLessThan(directApiIndex);
      if ("headers" in route && isRecord(route.headers)) {
        for (const key of Object.keys(route.headers)) {
          expect([
            "x-frame-options",
            "content-security-policy-report-only",
            "x-content-type-options",
          ]).not.toContain(key.toLowerCase());
        }
      }
    }

    for (const publicRoute of SITE_ROUTES) {
      const matched = routes.filter((route) => {
        if (!("src" in route) || !("dest" in route)) return false;
        const idx = routes.indexOf(route);
        return idx < directApiIndex && new RegExp(route.src).test(publicRoute.pathname);
      });
      expect(matched).toHaveLength(1);
    }

    const indexMdRoute = routes.find((route) => "dest" in route && route.dest === "/api/index-md");
    expect(indexMdRoute && "src" in indexMdRoute).toBe(true);
    if (indexMdRoute && "src" in indexMdRoute) {
      expect(new RegExp(indexMdRoute.src).test("/index.md")).toBe(true);
      expect(new RegExp(indexMdRoute.src).test("/indexXmd")).toBe(false);
    }

    const indexHtmlRoute = routes.find(
      (route) => "src" in route && route.src === "^/index\\.html$",
    );
    expect(indexHtmlRoute && "dest" in indexHtmlRoute ? indexHtmlRoute.dest : null).toBe(
      "/api/home",
    );
    expect(indexHtmlRoute ? routes.indexOf(indexHtmlRoute) : -1).toBeLessThan(filesystemIndex);

    const notFoundHtmlRoute = routes.find(
      (route) => "src" in route && route.src === "^/404\\.html$",
    );
    expect(notFoundHtmlRoute && "dest" in notFoundHtmlRoute ? notFoundHtmlRoute.dest : null).toBe(
      "/api/not-found?path=404.html",
    );
    expect(notFoundHtmlRoute ? routes.indexOf(notFoundHtmlRoute) : -1).toBeLessThan(
      filesystemIndex,
    );

    const directApiRoute = routes[directApiIndex];
    expect(directApiRoute && "src" in directApiRoute && "dest" in directApiRoute).toBe(true);
    if (directApiRoute && "src" in directApiRoute && "dest" in directApiRoute) {
      const regex = new RegExp(directApiRoute.src);
      for (const probe of [
        "/api",
        "/api/",
        "/api/site",
        "/api/site.ts",
        "/api/home",
        "/api/document",
        "/api/__route/home",
      ]) {
        expect(regex.test(probe)).toBe(true);
      }
      expect(directApiRoute.dest).toBe("/api/not-found?path=$1");
    }

    expect(config.functions["api/home.ts"]?.includeFiles).toBe(
      "{dist/index.html,.generated/content-revision.json}",
    );
    expect(config.functions["api/document.ts"]?.includeFiles).toBe(
      ".generated/content-revision.json",
    );
    expect(config.functions["api/index-md.ts"]?.includeFiles).toBe(
      ".generated/content-revision.json",
    );
    expect(config.functions["api/not-found.ts"]?.includeFiles).toBe("dist/404.html");
  });
});

describe("discovery and contract alignment", () => {
  it("aligns OpenAPI paths, AI catalog, MCP card, skills digest, setup prompt, and WebMCP", async () => {
    const openapi = renderOpenApiDocument();
    const paths = isRecord(openapi.paths) ? openapi.paths : {};
    for (const resource of AGENT_RESOURCES) {
      const pathname = pathnameOf(resource.path);
      const entry = paths[pathname];
      expect(isRecord(entry)).toBe(true);
      if (isRecord(entry)) {
        if (pathname === "/mcp") {
          expect(entry).toHaveProperty("post");
        } else {
          expect(entry).toHaveProperty("get");
        }
      }
    }

    const aiCatalog: unknown = JSON.parse(renderAiCatalog());
    expect(isRecord(aiCatalog) && Array.isArray(aiCatalog.entries)).toBe(true);
    if (isRecord(aiCatalog) && Array.isArray(aiCatalog.entries)) {
      for (const entry of aiCatalog.entries) {
        expect(isRecord(entry)).toBe(true);
        if (isRecord(entry)) {
          expect(String(entry.url).startsWith(SITE_ORIGIN)).toBe(true);
          expect(typeof entry.type).toBe("string");
        }
      }
    }

    const mcpCard: unknown = JSON.parse(renderMcpServerCard());
    expect(isRecord(mcpCard) && isRecord(mcpCard.transport)).toBe(true);
    if (isRecord(mcpCard) && isRecord(mcpCard.transport)) {
      expect(mcpCard.transport.endpoint).toBe("/mcp");
    }

    const skillText = renderReadPrAgentSkill();
    const emittedSkill = fs.readFileSync(
      path.join(distDir, ".well-known/agent-skills/read-pr-agent/SKILL.md"),
      "utf8",
    );
    expect(emittedSkill).toBe(skillText);
    const expectedDigest = await skillDigest(emittedSkill);
    const skillsIndex: unknown = JSON.parse(await renderAgentSkillsIndex());
    expect(isRecord(skillsIndex) && Array.isArray(skillsIndex.skills)).toBe(true);
    if (isRecord(skillsIndex) && Array.isArray(skillsIndex.skills)) {
      const firstSkill = skillsIndex.skills[0];
      expect(isRecord(firstSkill) && firstSkill.digest).toBe(expectedDigest);
    }

    const prompt = renderSetupPrompt(SITE_ORIGIN);
    for (const pathLink of [
      "/llms.txt",
      "/agents.md",
      "/index.md",
      "/llms?query=",
      "/openapi.json",
    ]) {
      expect(prompt).toContain(`${SITE_ORIGIN}${pathLink}`);
    }

    const webMcp = renderWebMcpScript();
    for (const resource of AGENT_RESOURCES) {
      expect(webMcp).toContain(resource.path);
    }
  });
});
