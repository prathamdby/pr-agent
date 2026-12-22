export const REVISION_IDS = ["landing", "llms", "agents", "openapi", "sitemap"] as const;

export type RevisionId = (typeof REVISION_IDS)[number];

export type ContentRevisionId = RevisionId | "landingHtml";

export type ContentRevision = {
  readonly hash: string;
  readonly revisedAt: string;
};

export type RevisionDateMap = Readonly<Record<RevisionId, string>>;

export type ContentRevisionManifest = Readonly<Record<RevisionId, ContentRevision>> & {
  readonly landingHtml: ContentRevision;
};

export type ConditionalHeaders = {
  readonly ifNoneMatch: string | null;
  readonly ifModifiedSince: string | null;
};

const SITEMAP_REVISION: Readonly<Record<string, RevisionId>> = {
  "/": "landing",
  "/index.md": "landing",
  "/llms.txt": "llms",
  "/agents.md": "agents",
  "/openapi.json": "openapi",
};

const MANIFEST_KEYS: ReadonlySet<string> = new Set([...REVISION_IDS, "landingHtml"]);
const DATE_KEYS: ReadonlySet<string> = new Set(REVISION_IDS);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const STAMP_HASH = /^[a-f0-9]{64}$/i;
const ETAG_HASH = /^[a-f0-9]{64}(?:[a-f0-9]{64})*$/i;
const ETAG_VARIANT = /^[A-Za-z0-9_-]+$/;

export function readRevisionDate(value: unknown, id: string) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`content revision ${id} is invalid`);
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new Error(`content revision ${id} is not a date`);
  }
  return new Date(parsed).toISOString();
}

export function readEntry(value: unknown, id: ContentRevisionId) {
  if (!isRecord(value)) {
    throw new Error(`content revision missing ${id}`);
  }
  const { hash, revisedAt } = value;
  if (typeof hash !== "string" || !STAMP_HASH.test(hash) || typeof revisedAt !== "string") {
    throw new Error(`content revision ${id} is invalid`);
  }
  if (Number.isNaN(Date.parse(revisedAt))) {
    throw new Error(`content revision ${id} is not a date`);
  }
  return { hash, revisedAt } satisfies ContentRevision;
}

export function readRevisionDates(value: unknown) {
  if (!isRecord(value)) {
    throw new Error("content revision dates are missing");
  }
  for (const key of Object.keys(value)) {
    if (!DATE_KEYS.has(key)) {
      throw new Error(`unexpected content revision date key ${key}`);
    }
  }
  return {
    landing: readRevisionDate(value.landing, "landing"),
    llms: readRevisionDate(value.llms, "llms"),
    agents: readRevisionDate(value.agents, "agents"),
    openapi: readRevisionDate(value.openapi, "openapi"),
    sitemap: readRevisionDate(value.sitemap, "sitemap"),
  } satisfies RevisionDateMap;
}

export function readRevisionManifest(value: unknown) {
  if (!isRecord(value)) {
    throw new Error("content revision manifest is missing");
  }
  for (const key of Object.keys(value)) {
    if (!MANIFEST_KEYS.has(key)) {
      throw new Error(`unexpected content revision manifest key ${key}`);
    }
  }
  const landing = readEntry(value.landing, "landing");
  const landingHtml = readEntry(value.landingHtml, "landingHtml");
  if (landingHtml.revisedAt !== landing.revisedAt) {
    throw new Error("content revision landingHtml date must match landing");
  }
  return {
    landing,
    landingHtml,
    llms: readEntry(value.llms, "llms"),
    agents: readEntry(value.agents, "agents"),
    openapi: readEntry(value.openapi, "openapi"),
    sitemap: readEntry(value.sitemap, "sitemap"),
  } satisfies ContentRevisionManifest;
}

export function revisionIdForSitemapPath(pathname: string) {
  const id = SITEMAP_REVISION[pathname];
  if (id === undefined) {
    throw new Error(`no content revision for ${pathname}`);
  }
  return id;
}

export function lastmodForSitemapPath(
  pathname: string,
  source: RevisionDateMap | ContentRevisionManifest,
) {
  const id = revisionIdForSitemapPath(pathname);
  const entry = source[id];
  return typeof entry === "string" ? entry : entry.revisedAt;
}

const HTTP_DATE_CACHE = new Map<string, string>();
const REVISED_MS_CACHE = new Map<string, number>();

function revisedAtMs(iso: string) {
  const cached = REVISED_MS_CACHE.get(iso);
  if (cached !== undefined) {
    return cached;
  }
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) {
    throw new Error(`content revision is not a date: ${iso}`);
  }
  REVISED_MS_CACHE.set(iso, parsed);
  return parsed;
}

export function httpDate(iso: string) {
  const cached = HTTP_DATE_CACHE.get(iso);
  if (cached !== undefined) {
    return cached;
  }
  const formatted = new Date(revisedAtMs(iso)).toUTCString();
  HTTP_DATE_CACHE.set(iso, formatted);
  return formatted;
}

export function entityTag(hash: string, variant?: string) {
  if (!ETAG_HASH.test(hash)) {
    throw new Error("content revision hash is not sha256");
  }
  if (variant !== undefined && !ETAG_VARIANT.test(variant)) {
    throw new Error("content revision variant is not a token");
  }
  return variant === undefined ? `"${hash}"` : `"${hash}-${variant}"`;
}

export function applyRevisionHeaders(
  headers: Headers,
  revision: ContentRevision,
  variant?: string,
) {
  headers.set("Last-Modified", httpDate(revision.revisedAt));
  headers.set("ETag", entityTag(revision.hash, variant));
}

function matchesNoneMatch(header: string, etag: string) {
  const trimmed = header.trim();
  if (trimmed === "*") {
    return true;
  }
  return trimmed.split(",").some((part) => {
    let token = part.trim();
    if (token.startsWith("W/")) {
      token = token.slice(2).trim();
    }
    return token === etag;
  });
}

function freshSince(header: string | null, revisedAt: string) {
  if (header === null || header.trim() === "") {
    return false;
  }
  const since = Date.parse(header);
  if (Number.isNaN(since)) {
    return false;
  }
  return Math.floor(since / 1000) >= Math.floor(revisedAtMs(revisedAt) / 1000);
}

export function conditionalResponse(
  conditional: ConditionalHeaders,
  revision: ContentRevision,
  options: {
    readonly variant?: string;
    readonly honorModifiedSince: boolean;
    readonly cacheControl?: string;
    readonly vary?: string;
    readonly extra?: (headers: Headers) => void;
  },
) {
  const etag = entityTag(revision.hash, options.variant);
  const noneMatch = conditional.ifNoneMatch;
  const hasNoneMatch = noneMatch !== null && noneMatch.trim() !== "";
  const matched = hasNoneMatch && matchesNoneMatch(noneMatch, etag);
  const since =
    options.honorModifiedSince &&
    !hasNoneMatch &&
    freshSince(conditional.ifModifiedSince, revision.revisedAt);
  if (!matched && !since) {
    return null;
  }
  const headers = new Headers();
  headers.set("ETag", etag);
  headers.set("Last-Modified", httpDate(revision.revisedAt));
  if (options.cacheControl !== undefined) {
    headers.set("Cache-Control", options.cacheControl);
  }
  if (options.vary !== undefined) {
    headers.set("Vary", options.vary);
  }
  options.extra?.(headers);
  return new Response(null, { status: 304, headers });
}
