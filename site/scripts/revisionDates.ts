import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isRecord,
  lastmodForSitemapPath,
  readRevisionDate,
  readRevisionDates,
  type ContentRevisionManifest,
  type RevisionDateMap,
  type RevisionId,
} from "../lib/contentRevision.ts";
import { buildRevisionManifest, stableDocumentBodies } from "../lib/contentRevisionCheck.ts";
import { renderSitemapXml } from "../lib/discovery.ts";
import { renderLlmsTxt } from "../lib/llmsKnowledge.ts";
import { renderOpenApiDocument } from "../lib/openapi.ts";
import { renderAgentInstructionsMarkdown, renderHomeMarkdown } from "../lib/pageMarkdown.ts";

const DEFAULT_SITE_DIR = fileURLToPath(new URL("..", import.meta.url));
const MAX_EPOCH_SECONDS = 253_402_300_799;

export const REVISION_INPUTS: Readonly<Record<RevisionId, readonly string[]>> = {
  landing: [
    "lib/content.ts",
    "lib/pageMarkdown.ts",
    "lib/accept.ts",
    "lib/acceptLanguage.ts",
    "lib/site.ts",
    "lib/agentResources.ts",
    "lib/discovery.ts",
    "lib/llmsNudge.ts",
    "lib/llmsKnowledge.ts",
    "lib/generatedRegistry.json",
    "lib/seo.ts",
    "lib/theme.ts",
    "lib/webMcp.ts",
    "components",
    "app",
    "styles",
    "index.html",
    "scripts/prerender.mjs",
    "scripts/revisionDates.ts",
    "lib/contentRevisionCheck.ts",
  ],
  llms: [
    "lib/llmsKnowledge.ts",
    "lib/content.ts",
    "lib/agentResources.ts",
    "lib/discovery.ts",
    "lib/site.ts",
    "lib/accept.ts",
    "lib/acceptLanguage.ts",
    "lib/generatedRegistry.json",
    "lib/contentRevisionCheck.ts",
  ],
  agents: [
    "lib/pageMarkdown.ts",
    "lib/llmsKnowledge.ts",
    "lib/content.ts",
    "lib/agentResources.ts",
    "lib/site.ts",
    "lib/contentRevisionCheck.ts",
  ],
  openapi: [
    "lib/openapi.ts",
    "lib/agentResources.ts",
    "lib/content.ts",
    "lib/llmsKnowledge.ts",
    "lib/site.ts",
    "lib/contentRevisionCheck.ts",
  ],
  sitemap: [
    "lib/discovery.ts",
    "lib/agentResources.ts",
    "lib/site.ts",
    "lib/contentRevision.ts",
    "lib/contentRevisionCheck.ts",
    "scripts/revisionDates.ts",
  ],
};

export type RevisionPathsOptions = {
  readonly siteDir?: string;
  readonly outDir?: string;
  readonly generatedDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
};

export type ResolveDatesOptions = {
  readonly siteDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
};

export function parseSourceDateEpoch(raw: string) {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid SOURCE_DATE_EPOCH "${raw}": expected non-negative integer seconds`);
  }
  const seconds = Number(trimmed);
  if (!Number.isSafeInteger(seconds) || seconds > MAX_EPOCH_SECONDS) {
    throw new Error(`Invalid SOURCE_DATE_EPOCH "${raw}": timestamp is out of range`);
  }
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid SOURCE_DATE_EPOCH "${raw}": not a valid timestamp`);
  }
  return date.toISOString();
}

export function resolveSitePaths(options: RevisionPathsOptions = {}) {
  const env = options.env ?? process.env;
  const siteDir = path.resolve(options.siteDir ?? DEFAULT_SITE_DIR);
  const outDirRaw = options.outDir ?? env.SITE_OUT_DIR ?? "dist";
  const generatedDirRaw = options.generatedDir ?? env.SITE_GENERATED_DIR ?? ".generated";
  const distDir = path.isAbsolute(outDirRaw) ? outDirRaw : path.join(siteDir, outDirRaw);
  const generatedDir = path.isAbsolute(generatedDirRaw)
    ? generatedDirRaw
    : path.join(siteDir, generatedDirRaw);
  return {
    siteDir,
    distDir,
    generatedDir,
    datesPath: path.join(generatedDir, "revision-dates.json"),
    manifestPath: path.join(generatedDir, "content-revision.json"),
  };
}

function runGit(cwd: string, args: readonly string[]) {
  try {
    return execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return null;
  }
}

function maxIso(values: readonly string[]) {
  let latest = values[0];
  if (latest === undefined) {
    throw new Error("cannot compute max timestamp of empty list");
  }
  let latestMs = Date.parse(latest);
  for (const candidate of values.slice(1)) {
    const ms = Date.parse(candidate);
    if (ms > latestMs) {
      latest = candidate;
      latestMs = ms;
    }
  }
  return latest;
}

function hasDirtyPaths(siteDir: string, relPaths: readonly string[]) {
  const status = runGit(siteDir, ["status", "--porcelain", "--", ...relPaths]);
  return status !== null && status.length > 0;
}

function gitCommitDateForPaths(siteDir: string, relPaths: readonly string[]) {
  const raw = runGit(siteDir, ["log", "-1", "--format=%cI", "--", ...relPaths]);
  if (raw === null || raw === "") {
    return null;
  }
  return readRevisionDate(raw, "git");
}

function resolveBuildNowIso(env: Readonly<Record<string, string | undefined>>, now?: () => Date) {
  const fixedNow = env.SITE_BUILD_NOW_ISO;
  if (fixedNow !== undefined && fixedNow.trim() !== "") {
    return readRevisionDate(fixedNow, "SITE_BUILD_NOW_ISO");
  }
  return (now?.() ?? new Date()).toISOString();
}

export function resolveRevisionDates(options: ResolveDatesOptions = {}): RevisionDateMap {
  const env = options.env ?? process.env;
  const siteDir = path.resolve(options.siteDir ?? DEFAULT_SITE_DIR);

  if (env.SOURCE_DATE_EPOCH !== undefined && env.SOURCE_DATE_EPOCH.trim() !== "") {
    const epochIso = parseSourceDateEpoch(env.SOURCE_DATE_EPOCH);
    return readRevisionDates({
      landing: epochIso,
      llms: epochIso,
      agents: epochIso,
      openapi: epochIso,
      sitemap: epochIso,
    });
  }

  const buildNowIso = resolveBuildNowIso(env, options.now);
  const insideWorkTree = runGit(siteDir, ["rev-parse", "--is-inside-work-tree"]);
  if (insideWorkTree !== "true") {
    return readRevisionDates({
      landing: buildNowIso,
      llms: buildNowIso,
      agents: buildNowIso,
      openapi: buildNowIso,
      sitemap: buildNowIso,
    });
  }

  const headRaw = runGit(siteDir, ["log", "-1", "--format=%cI", "HEAD"]);
  const headIso =
    headRaw !== null && headRaw !== "" ? readRevisionDate(headRaw, "HEAD") : buildNowIso;
  const shallow = runGit(siteDir, ["rev-parse", "--is-shallow-repository"]) === "true";

  const docIds = ["landing", "llms", "agents", "openapi"] as const;
  const resolved: Record<(typeof docIds)[number], string> = {
    landing: headIso,
    llms: headIso,
    agents: headIso,
    openapi: headIso,
  };

  for (const id of docIds) {
    const inputs = REVISION_INPUTS[id];
    if (hasDirtyPaths(siteDir, inputs)) {
      resolved[id] = buildNowIso;
      continue;
    }
    if (shallow) {
      resolved[id] = headIso;
      continue;
    }
    resolved[id] = gitCommitDateForPaths(siteDir, inputs) ?? headIso;
  }

  const sitemapOwn = hasDirtyPaths(siteDir, REVISION_INPUTS.sitemap)
    ? buildNowIso
    : shallow
      ? headIso
      : (gitCommitDateForPaths(siteDir, REVISION_INPUTS.sitemap) ?? headIso);

  const sitemap = maxIso([
    sitemapOwn,
    resolved.landing,
    resolved.llms,
    resolved.agents,
    resolved.openapi,
  ]);

  return readRevisionDates({
    landing: resolved.landing,
    llms: resolved.llms,
    agents: resolved.agents,
    openapi: resolved.openapi,
    sitemap,
  });
}

function writeFileAtomic(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, content, "utf8");
  fs.renameSync(tempPath, filePath);
}

export function prepareRevisionDates(
  options: RevisionPathsOptions & { readonly now?: () => Date } = {},
) {
  const paths = resolveSitePaths(options);
  const dates = resolveRevisionDates(options);
  fs.rmSync(paths.manifestPath, { force: true });
  writeFileAtomic(paths.datesPath, `${JSON.stringify(dates, null, 2)}\n`);
  return dates;
}

export function readPreparedRevisionDates(options: RevisionPathsOptions = {}) {
  const paths = resolveSitePaths(options);
  if (!fs.existsSync(paths.datesPath)) {
    throw new Error(
      `Prepared revision dates are missing at ${paths.datesPath}; run bun run prepare:revisions first`,
    );
  }
  const parsed: unknown = JSON.parse(fs.readFileSync(paths.datesPath, "utf8"));
  return readRevisionDates(parsed);
}

function assertEmittedDocumentMatches(distDir: string, relPath: string, expected: string) {
  const filePath = path.join(distDir, relPath);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Emitted static document is missing: ${relPath}`);
  }
  const actual = fs.readFileSync(filePath, "utf8");
  if (actual !== expected) {
    throw new Error(`Emitted static document disagrees with renderer: ${relPath}`);
  }
}

function assertHtmlJsonLdDateMatches(html: string, expectedDate: string) {
  const match = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
  if (match === null) {
    throw new Error("Prerendered index.html is missing JSON-LD metadata");
  }
  const payload: unknown = JSON.parse(match[1] ?? "");
  if (!isRecord(payload) || !Array.isArray(payload["@graph"])) {
    throw new Error("Prerendered index.html JSON-LD is malformed");
  }
  const graph: readonly unknown[] = payload["@graph"];
  const website = graph.find((entry) => isRecord(entry) && entry["@type"] === "WebSite");
  const dateModified = isRecord(website) ? website.dateModified : undefined;
  if (dateModified !== expectedDate) {
    throw new Error(
      `Prerendered index.html dateModified (${String(dateModified)}) does not match landing revision date (${expectedDate})`,
    );
  }
}

export function finalizeRevisionManifest(
  options: RevisionPathsOptions = {},
): ContentRevisionManifest {
  const paths = resolveSitePaths(options);
  const dates = readPreparedRevisionDates(options);
  const htmlPath = path.join(paths.distDir, "index.html");
  if (!fs.existsSync(htmlPath)) {
    throw new Error(`Prerendered index.html is missing at ${htmlPath}`);
  }
  const htmlBytes = fs.readFileSync(htmlPath);
  assertHtmlJsonLdDateMatches(htmlBytes.toString("utf8"), dates.landing);

  const expectedSitemap = renderSitemapXml((pathname) => lastmodForSitemapPath(pathname, dates));
  assertEmittedDocumentMatches(paths.distDir, "sitemap.xml", expectedSitemap);
  assertEmittedDocumentMatches(paths.distDir, "llms.txt", renderLlmsTxt());
  assertEmittedDocumentMatches(paths.distDir, "agents.md", renderAgentInstructionsMarkdown());
  assertEmittedDocumentMatches(
    paths.distDir,
    "openapi.json",
    JSON.stringify(renderOpenApiDocument()),
  );
  assertEmittedDocumentMatches(paths.distDir, "index.md", renderHomeMarkdown());

  const bodies = stableDocumentBodies(dates);
  const manifest = buildRevisionManifest(dates, htmlBytes, bodies);
  writeFileAtomic(paths.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
