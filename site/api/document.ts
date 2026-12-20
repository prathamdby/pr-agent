import {
  agentSkillsIndexResponse,
  aiCatalogResponse,
  apiCatalogResponse,
  authMarkdownResponse,
  mcpServerCardResponse,
  siteHealthResponse,
  skillMarkdownResponse,
} from "../lib/agentDiscovery.ts";
import { renderRobotsTxt } from "../lib/discovery.ts";
import { siteManifestResponse } from "../lib/seo.ts";
import {
  agentInstructionsResponse,
  conditionalHeaders,
  headResponse,
  llmsProfileResponse,
  openApiResponse,
  sitemapResponse,
} from "../lib/siteHttp.ts";

type DocumentHandler = (request: Request) => Response | Promise<Response>;

const documents: Record<string, DocumentHandler> = {
  agents: (request) => agentInstructionsResponse(conditionalHeaders(request)),
  "ai-catalog": () => aiCatalogResponse(),
  "api-catalog": () => apiCatalogResponse(),
  auth: () => authMarkdownResponse(),
  health: () => siteHealthResponse(),
  "llms.txt": (request) => llmsProfileResponse(conditionalHeaders(request)),
  manifest: () => siteManifestResponse(),
  "mcp-card": () => mcpServerCardResponse(),
  openapi: (request) => openApiResponse(conditionalHeaders(request)),
  robots: () =>
    new Response(renderRobotsTxt(), {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    }),
  sitemap: (request) => sitemapResponse(conditionalHeaders(request)),
  "skills-index": async () => agentSkillsIndexResponse(),
  skill: () => skillMarkdownResponse(),
};

export async function GET(request: Request) {
  const name = new URL(request.url).searchParams.get("doc") ?? "";
  const handler = Object.hasOwn(documents, name) ? documents[name] : undefined;
  if (handler === undefined) {
    return new Response("Not Found\n", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  return handler(request);
}

export function HEAD(request: Request) {
  return headResponse(request, GET);
}
