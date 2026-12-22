import { createHash } from "node:crypto";
import { AGENT_RESOURCES } from "./agentResources.ts";
import { FETCH_MARKDOWN_LANGUAGES } from "./content.ts";
import {
  lastmodForSitemapPath,
  readRevisionDates,
  readRevisionManifest,
  REVISION_IDS,
  revisionIdForSitemapPath,
  type ContentRevisionManifest,
  type RevisionDateMap,
  type RevisionId,
} from "./contentRevision.ts";
import { renderSitemapXml } from "./discovery.ts";
import { renderLlmsTxt } from "./llmsKnowledge.ts";
import { renderOpenApiDocument } from "./openapi.ts";
import { renderAgentInstructionsMarkdown, renderHomeMarkdown } from "./pageMarkdown.ts";
import { SITE_ORIGIN } from "./site.ts";

export const ORIGIN_TOKEN = "https://origin.invalid";

export const CONTENT_REVISION_MISMATCH =
  "site/.generated/content-revision.json does not match the rendered documents";

export const CONTENT_REVISION_HOST = "content revision hash input contains a site host";

export function redactOrigin(body: string, origin: string) {
  return body.split(origin).join(ORIGIN_TOKEN);
}

export function sha256(body: string | Uint8Array) {
  return createHash("sha256").update(body).digest("hex");
}

export function stableDocumentBodies(dates: RevisionDateMap) {
  const validated = readRevisionDates(dates);
  const landing = FETCH_MARKDOWN_LANGUAGES.map((language) =>
    redactOrigin(renderHomeMarkdown(language), SITE_ORIGIN),
  ).join("\n");
  return {
    landing,
    llms: redactOrigin(renderLlmsTxt(), SITE_ORIGIN),
    agents: renderAgentInstructionsMarkdown(),
    openapi: redactOrigin(JSON.stringify(renderOpenApiDocument()), SITE_ORIGIN),
    sitemap: renderSitemapXml(
      (pathname) => lastmodForSitemapPath(pathname, validated),
      ORIGIN_TOKEN,
    ),
  } satisfies Record<RevisionId, string>;
}

export function revisionHashes(bodies: Record<RevisionId, string>) {
  return {
    landing: sha256(bodies.landing),
    llms: sha256(bodies.llms),
    agents: sha256(bodies.agents),
    openapi: sha256(bodies.openapi),
    sitemap: sha256(bodies.sitemap),
  } satisfies Record<RevisionId, string>;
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
      revisionIdForSitemapPath(resource.path);
    }
  }
}

export function buildRevisionManifest(
  dates: RevisionDateMap,
  html: string | Uint8Array,
  bodies?: Record<RevisionId, string>,
) {
  const validatedDates = readRevisionDates(dates);
  const rendered = bodies ?? stableDocumentBodies(validatedDates);
  assertHostStable(rendered);
  assertSitemapCoverage();
  const hashes = revisionHashes(rendered);
  return readRevisionManifest({
    landing: { hash: hashes.landing, revisedAt: validatedDates.landing },
    landingHtml: { hash: sha256(html), revisedAt: validatedDates.landing },
    llms: { hash: hashes.llms, revisedAt: validatedDates.llms },
    agents: { hash: hashes.agents, revisedAt: validatedDates.agents },
    openapi: { hash: hashes.openapi, revisedAt: validatedDates.openapi },
    sitemap: { hash: hashes.sitemap, revisedAt: validatedDates.sitemap },
  });
}

export function assertRevisionManifestMatches(
  manifest: ContentRevisionManifest,
  html: string | Uint8Array,
  bodies?: Record<RevisionId, string>,
) {
  const validated = readRevisionManifest(manifest);
  const expected = buildRevisionManifest(
    {
      landing: validated.landing.revisedAt,
      llms: validated.llms.revisedAt,
      agents: validated.agents.revisedAt,
      openapi: validated.openapi.revisedAt,
      sitemap: validated.sitemap.revisedAt,
    },
    html,
    bodies,
  );
  for (const id of [...REVISION_IDS, "landingHtml"] as const) {
    if (validated[id].hash !== expected[id].hash) {
      throw new Error(`${CONTENT_REVISION_MISMATCH} (${id})`);
    }
  }
}
