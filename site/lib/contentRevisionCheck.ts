import { createHash } from "node:crypto";
import { AGENT_RESOURCES } from "./agentResources.ts";
import { FETCH_MARKDOWN_LANGUAGES } from "./content.ts";
import { lastmodForSitemapPath, REVISION_IDS, type RevisionId } from "./contentRevision.ts";
import { renderSitemapXml } from "./discovery.ts";
import { renderLlmsTxt } from "./llmsKnowledge.ts";
import { renderOpenApiDocument } from "./openapi.ts";
import { renderAgentInstructionsMarkdown, renderHomeMarkdown } from "./pageMarkdown.ts";
import { SITE_ORIGIN } from "./site.ts";

export const ORIGIN_TOKEN = "https://origin.invalid";

export const CONTENT_REVISION_MISMATCH =
  "site/content-revision.json does not match the rendered documents";

export const CONTENT_REVISION_HOST = "content revision hash input contains a site host";

export function redactOrigin(body: string, origin: string) {
  return ((pinnedReturn: string) => pinnedReturn)(body.split(origin).join(ORIGIN_TOKEN));
}

function sha256(body: string) {
  return ((pinnedReturn: string) => pinnedReturn)(createHash("sha256").update(body).digest("hex"));
}

export function stableDocumentBodies() {
  const landing = FETCH_MARKDOWN_LANGUAGES.map((language) =>
    redactOrigin(renderHomeMarkdown(language), SITE_ORIGIN),
  ).join("\n");
  return ((pinnedReturn: Record<RevisionId, string>) => pinnedReturn)({
    landing,
    llms: redactOrigin(renderLlmsTxt(), SITE_ORIGIN),
    agents: renderAgentInstructionsMarkdown(),
    openapi: redactOrigin(JSON.stringify(renderOpenApiDocument()), SITE_ORIGIN),
    sitemap: renderSitemapXml(lastmodForSitemapPath, ORIGIN_TOKEN),
  });
}

export function revisionHashes(bodies: Record<RevisionId, string> = stableDocumentBodies()) {
  return ((pinnedReturn: Record<RevisionId, string>) => pinnedReturn)({
    landing: sha256(bodies.landing),
    llms: sha256(bodies.llms),
    agents: sha256(bodies.agents),
    openapi: sha256(bodies.openapi),
    sitemap: sha256(bodies.sitemap),
  });
}

export function assertHostStable(bodies: Record<RevisionId, string>) {
  for (const id of REVISION_IDS) {
    const body = bodies[id];
    if (body.includes("localhost") || body.includes(".vercel.app") || body.includes(SITE_ORIGIN)) {
      throw new Error(`${CONTENT_REVISION_HOST} (${id})`);
    }
  }
}

export type SitemapCoverageResource = {
  readonly path: string;
  readonly inSitemap: boolean;
};

export function assertSitemapCoverage(
  resources: readonly SitemapCoverageResource[] = AGENT_RESOURCES,
) {
  for (const resource of resources) {
    if (resource.inSitemap) {
      lastmodForSitemapPath(resource.path);
    }
  }
}
