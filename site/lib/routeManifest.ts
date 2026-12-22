import {
  agentSkillsIndexResponse,
  aiCatalogResponse,
  apiCatalogResponse,
  authMarkdownResponse,
  mcpServerCardResponse,
  renderAgentSkillsIndex,
  renderAiCatalog,
  renderApiCatalog,
  renderAuthMd,
  renderMcpServerCard,
  renderReadPrAgentSkill,
  renderSiteHealth,
  siteHealthResponse,
  skillMarkdownResponse,
} from "./agentDiscovery.ts";
import { AGENT_RESOURCES, type AgentResource } from "./agentResources.ts";
import { lastmodForSitemapPath, type RevisionDateMap } from "./contentRevision.ts";
import { renderRobotsTxt, renderSitemapXml } from "./discovery.ts";
import { llmsQueryResponse } from "./llmsHttp.ts";
import { renderLlmsTxt } from "./llmsKnowledge.ts";
import { mcpPostResponse } from "./mcpServer.ts";
import { renderOpenApiDocument } from "./openapi.ts";
import { renderAgentInstructionsMarkdown, renderHomeMarkdown } from "./pageMarkdown.ts";
import { siteManifest, siteManifestResponse } from "./seo.ts";
import {
  agentInstructionsResponse,
  conditionalHeaders,
  decorateHtmlResponse,
  homeMarkdownDocumentResponse,
  landingHtmlConditional,
  llmsProfileResponse,
  negotiateHomeRequest,
  openApiResponse,
  sitemapResponse,
} from "./siteHttp.ts";

export type HttpMethod = "GET" | "HEAD" | "POST";

export type HtmlDocumentSource = string | null | (() => string | null | Promise<string | null>);

export type HtmlDocuments = {
  readonly index: HtmlDocumentSource;
  readonly notFound: HtmlDocumentSource;
};

export type SiteRouteKind =
  | "home"
  | "index-markdown"
  | "llms-query-text"
  | "llms-query-json"
  | "mcp"
  | "document";

export type DocumentRouteKey =
  | "robots"
  | "sitemap"
  | "openapi"
  | "agents"
  | "auth"
  | "llms.txt"
  | "health"
  | "manifest"
  | "api-catalog"
  | "ai-catalog"
  | "mcp-card"
  | "skills-index"
  | "skill";

export type StaticEmission = {
  readonly relativePath: string;
  readonly render: (revisionDates: RevisionDateMap) => string | Promise<string>;
};

export type SiteRouteDefinition = {
  readonly id: string;
  readonly pathname: string;
  readonly resource: AgentResource | null;
  readonly kind: SiteRouteKind;
  readonly docKey?: DocumentRouteKey;
  readonly methods: readonly HttpMethod[];
  readonly staticEmission: StaticEmission | null;
  readonly handle: (request: Request, documents: HtmlDocuments) => Response | Promise<Response>;
};

export type AssetCacheRule = {
  readonly pattern: string;
  readonly cacheControl: string;
};

export const READ_ONLY_METHODS: readonly HttpMethod[] = ["GET", "HEAD"];
export const MCP_METHODS: readonly HttpMethod[] = ["POST"];

export const ASSET_CACHE_RULES: readonly AssetCacheRule[] = [
  {
    pattern: "/assets/(.*)",
    cacheControl: "public, max-age=31536000, immutable",
  },
  {
    pattern: "/fonts/(.*)",
    cacheControl: "public, max-age=2592000, stale-while-revalidate=604800",
  },
  {
    pattern: "/screenshots/(.*)",
    cacheControl: "public, max-age=2592000, stale-while-revalidate=604800",
  },
  {
    pattern: "/(logo|favicon|apple-touch-icon|og-image)\\.png",
    cacheControl: "public, max-age=2592000, stale-while-revalidate=604800",
  },
];

export const FALLBACK_ROUTE = {
  id: "not-found",
  methods: READ_ONLY_METHODS,
} as const;

export const INLINE_NOT_FOUND_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="robots" content="noindex, follow"/><title>404 Not Found</title></head><body><main id="main-content"><h1>404 Not Found</h1></main></body></html>';

export function pathnameOf(resourcePath: string) {
  const queryIndex = resourcePath.indexOf("?");
  return queryIndex === -1 ? resourcePath : resourcePath.slice(0, queryIndex);
}

export async function resolveHtmlDocument(source: HtmlDocumentSource): Promise<string | null> {
  return typeof source === "function" ? await source() : source;
}

const RESOURCES_BY_PATH: ReadonlyMap<string, AgentResource> = new Map(
  AGENT_RESOURCES.map((resource) => [pathnameOf(resource.path), resource] as const),
);

function requiredResource(pathname: string): AgentResource {
  const resource = RESOURCES_BY_PATH.get(pathname);
  if (resource === undefined) {
    throw new Error(`Missing AGENT_RESOURCES entry for ${pathname}`);
  }
  return resource;
}

async function handleHomeRoute(request: Request, documents: HtmlDocuments): Promise<Response> {
  const url = new URL(request.url);
  const conditional = conditionalHeaders(request);
  const negotiated = negotiateHomeRequest(
    request.headers.get("Accept"),
    request.headers.get("Accept-Language"),
    conditional,
  );
  if (negotiated !== null) {
    return negotiated;
  }
  const html = await resolveHtmlDocument(documents.index);
  if (html === null) {
    return Response.redirect(new URL("/index.html", url.origin), 307);
  }
  const notModified = landingHtmlConditional(conditional.ifNoneMatch, conditional.ifModifiedSince);
  if (notModified !== null) {
    return notModified;
  }
  return decorateHtmlResponse(
    new Response(html, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    }),
  );
}

export const SITE_ROUTES: readonly SiteRouteDefinition[] = [
  {
    id: "home",
    pathname: "/",
    resource: requiredResource("/"),
    kind: "home",
    methods: READ_ONLY_METHODS,
    staticEmission: null,
    handle: handleHomeRoute,
  },
  {
    id: "index-md",
    pathname: "/index.md",
    resource: requiredResource("/index.md"),
    kind: "index-markdown",
    methods: READ_ONLY_METHODS,
    staticEmission: {
      relativePath: "index.md",
      render: () => renderHomeMarkdown(),
    },
    handle: (request) =>
      homeMarkdownDocumentResponse(
        request.headers.get("Accept-Language"),
        conditionalHeaders(request),
      ),
  },
  {
    id: "llms",
    pathname: "/llms",
    resource: requiredResource("/llms"),
    kind: "llms-query-text",
    methods: READ_ONLY_METHODS,
    staticEmission: null,
    handle: (request) => llmsQueryResponse(request, "text"),
  },
  {
    id: "llms-json",
    pathname: "/llms/json",
    resource: requiredResource("/llms/json"),
    kind: "llms-query-json",
    methods: READ_ONLY_METHODS,
    staticEmission: null,
    handle: (request) => llmsQueryResponse(request, "json"),
  },
  {
    id: "mcp",
    pathname: "/mcp",
    resource: requiredResource("/mcp"),
    kind: "mcp",
    methods: MCP_METHODS,
    staticEmission: null,
    handle: (request) => mcpPostResponse(request),
  },
  {
    id: "robots",
    pathname: "/robots.txt",
    resource: requiredResource("/robots.txt"),
    kind: "document",
    docKey: "robots",
    methods: READ_ONLY_METHODS,
    staticEmission: {
      relativePath: "robots.txt",
      render: () => renderRobotsTxt(),
    },
    handle: () =>
      new Response(renderRobotsTxt(), {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      }),
  },
  {
    id: "sitemap",
    pathname: "/sitemap.xml",
    resource: requiredResource("/sitemap.xml"),
    kind: "document",
    docKey: "sitemap",
    methods: READ_ONLY_METHODS,
    staticEmission: {
      relativePath: "sitemap.xml",
      render: (revisionDates) =>
        renderSitemapXml((pathname) => lastmodForSitemapPath(pathname, revisionDates)),
    },
    handle: (request) => sitemapResponse(conditionalHeaders(request)),
  },
  {
    id: "openapi",
    pathname: "/openapi.json",
    resource: requiredResource("/openapi.json"),
    kind: "document",
    docKey: "openapi",
    methods: READ_ONLY_METHODS,
    staticEmission: {
      relativePath: "openapi.json",
      render: () => JSON.stringify(renderOpenApiDocument()),
    },
    handle: (request) => openApiResponse(conditionalHeaders(request)),
  },
  {
    id: "agents",
    pathname: "/agents.md",
    resource: requiredResource("/agents.md"),
    kind: "document",
    docKey: "agents",
    methods: READ_ONLY_METHODS,
    staticEmission: {
      relativePath: "agents.md",
      render: () => renderAgentInstructionsMarkdown(),
    },
    handle: (request) => agentInstructionsResponse(conditionalHeaders(request)),
  },
  {
    id: "auth",
    pathname: "/auth.md",
    resource: requiredResource("/auth.md"),
    kind: "document",
    docKey: "auth",
    methods: READ_ONLY_METHODS,
    staticEmission: {
      relativePath: "auth.md",
      render: () => renderAuthMd(),
    },
    handle: () => authMarkdownResponse(),
  },
  {
    id: "llms-txt",
    pathname: "/llms.txt",
    resource: requiredResource("/llms.txt"),
    kind: "document",
    docKey: "llms.txt",
    methods: READ_ONLY_METHODS,
    staticEmission: {
      relativePath: "llms.txt",
      render: () => renderLlmsTxt(),
    },
    handle: (request) => llmsProfileResponse(conditionalHeaders(request)),
  },
  {
    id: "health",
    pathname: "/health",
    resource: requiredResource("/health"),
    kind: "document",
    docKey: "health",
    methods: READ_ONLY_METHODS,
    staticEmission: {
      relativePath: "health",
      render: () => renderSiteHealth(),
    },
    handle: () => siteHealthResponse(),
  },
  {
    id: "manifest",
    pathname: "/site.webmanifest",
    resource: null,
    kind: "document",
    docKey: "manifest",
    methods: READ_ONLY_METHODS,
    staticEmission: {
      relativePath: "site.webmanifest",
      render: () => `${JSON.stringify(siteManifest(), null, 2)}\n`,
    },
    handle: () => siteManifestResponse(),
  },
  {
    id: "api-catalog",
    pathname: "/.well-known/api-catalog",
    resource: requiredResource("/.well-known/api-catalog"),
    kind: "document",
    docKey: "api-catalog",
    methods: READ_ONLY_METHODS,
    staticEmission: {
      relativePath: ".well-known/api-catalog",
      render: () => renderApiCatalog(),
    },
    handle: () => apiCatalogResponse(),
  },
  {
    id: "ai-catalog",
    pathname: "/.well-known/ai-catalog.json",
    resource: requiredResource("/.well-known/ai-catalog.json"),
    kind: "document",
    docKey: "ai-catalog",
    methods: READ_ONLY_METHODS,
    staticEmission: {
      relativePath: ".well-known/ai-catalog.json",
      render: () => renderAiCatalog(),
    },
    handle: () => aiCatalogResponse(),
  },
  {
    id: "mcp-card",
    pathname: "/.well-known/mcp/server-card.json",
    resource: requiredResource("/.well-known/mcp/server-card.json"),
    kind: "document",
    docKey: "mcp-card",
    methods: READ_ONLY_METHODS,
    staticEmission: {
      relativePath: ".well-known/mcp/server-card.json",
      render: () => renderMcpServerCard(),
    },
    handle: () => mcpServerCardResponse(),
  },
  {
    id: "skills-index",
    pathname: "/.well-known/agent-skills/index.json",
    resource: requiredResource("/.well-known/agent-skills/index.json"),
    kind: "document",
    docKey: "skills-index",
    methods: READ_ONLY_METHODS,
    staticEmission: {
      relativePath: ".well-known/agent-skills/index.json",
      render: () => renderAgentSkillsIndex(),
    },
    handle: () => agentSkillsIndexResponse(),
  },
  {
    id: "skill",
    pathname: "/.well-known/agent-skills/read-pr-agent/SKILL.md",
    resource: requiredResource("/.well-known/agent-skills/read-pr-agent/SKILL.md"),
    kind: "document",
    docKey: "skill",
    methods: READ_ONLY_METHODS,
    staticEmission: {
      relativePath: ".well-known/agent-skills/read-pr-agent/SKILL.md",
      render: () => renderReadPrAgentSkill(),
    },
    handle: () => skillMarkdownResponse(),
  },
];

function validatePathname(pathname: string) {
  if (
    !pathname.startsWith("/") ||
    pathname.includes("?") ||
    pathname.includes("#") ||
    pathname.includes("..") ||
    /\s/.test(pathname)
  ) {
    throw new Error(`Invalid route pathname: ${pathname}`);
  }
}

function validateStaticEmission(route: SiteRouteDefinition) {
  const emission = route.staticEmission;
  if (emission === null) {
    return;
  }
  const rel = emission.relativePath;
  if (rel === "" || rel.startsWith("/") || rel.includes("..") || rel.includes("\\")) {
    throw new Error(`Invalid static emission path for ${route.pathname}: ${rel}`);
  }
  if (rel !== route.pathname.slice(1)) {
    throw new Error(`Static emission path ${rel} does not match public pathname ${route.pathname}`);
  }
}

function validateMethods(route: SiteRouteDefinition) {
  if (route.methods.length === 0) {
    throw new Error(`Route ${route.pathname} must declare at least one HTTP method`);
  }
  const unique = new Set(route.methods);
  if (unique.size !== route.methods.length) {
    throw new Error(`Route ${route.pathname} contains duplicate HTTP methods`);
  }
  if (route.kind === "mcp" && (route.methods.length !== 1 || route.methods[0] !== "POST")) {
    throw new Error(`MCP route ${route.pathname} must only allow POST`);
  }
  if (route.kind !== "mcp" && route.methods.includes("POST")) {
    throw new Error(`Read-only route ${route.pathname} must not allow POST`);
  }
}

export function buildSiteRouteMap(
  routes: readonly SiteRouteDefinition[],
  resources: readonly AgentResource[] = AGENT_RESOURCES,
): ReadonlyMap<string, SiteRouteDefinition> {
  const byPath = new Map<string, SiteRouteDefinition>();
  const seenIds = new Set<string>();
  const seenDocKeys = new Set<string>();
  const seenStaticPaths = new Set<string>();

  for (const route of routes) {
    validatePathname(route.pathname);
    validateMethods(route);
    validateStaticEmission(route);

    if (byPath.has(route.pathname)) {
      throw new Error(`Duplicate route pathname: ${route.pathname}`);
    }
    if (seenIds.has(route.id)) {
      throw new Error(`Duplicate route id: ${route.id}`);
    }
    if (route.kind === "document") {
      if (route.docKey === undefined) {
        throw new Error(`Document route ${route.pathname} is missing docKey`);
      }
      if (seenDocKeys.has(route.docKey)) {
        throw new Error(`Duplicate document route key: ${route.docKey}`);
      }
      seenDocKeys.add(route.docKey);
    } else if (route.docKey !== undefined) {
      throw new Error(`Non-document route ${route.pathname} must not set docKey`);
    }

    if (route.staticEmission !== null) {
      if (seenStaticPaths.has(route.staticEmission.relativePath)) {
        throw new Error(`Duplicate static emission path: ${route.staticEmission.relativePath}`);
      }
      seenStaticPaths.add(route.staticEmission.relativePath);
    }

    if (route.resource !== null && pathnameOf(route.resource.path) !== route.pathname) {
      throw new Error(
        `Route ${route.pathname} disagrees with resource path ${route.resource.path}`,
      );
    }

    byPath.set(route.pathname, route);
    seenIds.add(route.id);
  }

  for (const resource of resources) {
    const expectedPath = pathnameOf(resource.path);
    const matched = byPath.get(expectedPath);
    if (matched === undefined) {
      throw new Error(`AGENT_RESOURCES entry ${resource.path} is missing from route manifest`);
    }
    if (matched.resource !== resource) {
      throw new Error(`Route ${expectedPath} must reference its AGENT_RESOURCES entry`);
    }
  }

  return byPath;
}

export const SITE_ROUTES_BY_PATH: ReadonlyMap<string, SiteRouteDefinition> =
  buildSiteRouteMap(SITE_ROUTES);

export const DOCUMENT_ROUTES_BY_KEY: ReadonlyMap<string, SiteRouteDefinition> = new Map(
  SITE_ROUTES.filter(
    (route): route is SiteRouteDefinition & { readonly docKey: DocumentRouteKey } =>
      route.docKey !== undefined,
  ).map((route) => [route.docKey, route] as const),
);

export const STATIC_EMITTED_ROUTES: readonly (SiteRouteDefinition & {
  readonly staticEmission: StaticEmission;
})[] = SITE_ROUTES.filter(
  (route): route is SiteRouteDefinition & { readonly staticEmission: StaticEmission } =>
    route.staticEmission !== null,
);
