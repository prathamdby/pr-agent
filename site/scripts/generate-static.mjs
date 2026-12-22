import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderRobotsTxt } from "../lib/discovery.ts";
import { renderSitemapXml } from "../lib/discovery.ts";
import { lastmodForSitemapPath } from "../lib/contentRevision.ts";
import { readPreparedRevisionDates } from "./revisionDates.ts";
import { renderLlmsTxt } from "../lib/llmsKnowledge.ts";
import { renderOpenApiDocument } from "../lib/openapi.ts";
import { siteManifest } from "../lib/seo.ts";
import { renderAgentInstructionsMarkdown, renderHomeMarkdown } from "../lib/pageMarkdown.ts";
import {
  renderAuthMd,
  renderReadPrAgentSkill,
  renderSiteHealth,
  renderMcpServerCard,
  renderAiCatalog,
  renderApiCatalog,
  renderAgentSkillsIndex,
} from "../lib/agentDiscovery.ts";

const siteDir = fileURLToPath(new URL("..", import.meta.url));
const distDir = path.join(siteDir, process.env.SITE_OUT_DIR ?? "dist");

async function write(relPath, body) {
  const target = path.join(distDir, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, body);
}

const revisionDates = readPreparedRevisionDates({ siteDir });

const files = {
  "robots.txt": renderRobotsTxt(),
  "sitemap.xml": renderSitemapXml((pathname) => lastmodForSitemapPath(pathname, revisionDates)),
  "llms.txt": renderLlmsTxt(),
  "agents.md": renderAgentInstructionsMarkdown(),
  "openapi.json": JSON.stringify(renderOpenApiDocument()),
  "site.webmanifest": `${JSON.stringify(siteManifest(), null, 2)}\n`,
  health: renderSiteHealth(),
  "auth.md": renderAuthMd(),
  "index.md": renderHomeMarkdown(),
  ".well-known/ai-catalog.json": renderAiCatalog(),
  ".well-known/api-catalog": renderApiCatalog(),
  ".well-known/mcp/server-card.json": renderMcpServerCard(),
  ".well-known/agent-skills/index.json": await renderAgentSkillsIndex(),
  ".well-known/agent-skills/read-pr-agent/SKILL.md": renderReadPrAgentSkill(),
};

for (const [relPath, body] of Object.entries(files)) {
  await write(relPath, body);
}
console.log(`Emitted ${Object.keys(files).length} static machine-readable files`);
