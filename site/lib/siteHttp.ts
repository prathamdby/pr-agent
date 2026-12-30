import { negotiateType } from "./accept.ts";
import { negotiateProgrammingLanguage } from "./acceptLanguage.ts";
import {
  AI_CATALOG,
  API_CATALOG,
  LANDING_PAGE,
  LANDING_PAGE_MARKDOWN,
  LLMS_TXT_PROFILE,
} from "./agentResources.ts";
import { FETCH_MARKDOWN_LANGUAGES } from "./content.ts";
import {
  applyRevisionHeaders,
  conditionalResponse,
  lastmodForSitemapPath,
  type ConditionalHeaders,
} from "./contentRevision.ts";
import { getContentRevisionManifest, revisionFor } from "./contentRevisionStore.ts";
import { renderSitemapXml } from "./discovery.ts";
import { renderLlmsTxt } from "./llmsKnowledge.ts";
import { renderOpenApiDocument } from "./openapi.ts";
import { SITE_ORIGIN } from "./site.ts";
import {
  renderAgentInstructionsMarkdown,
  renderHomeMarkdown,
  renderNotFoundMarkdown,
} from "./pageMarkdown.ts";

const HTML_TYPE = "text/html";
const MARKDOWN_TYPE = "text/markdown";

const PAGE_TYPES = [HTML_TYPE, MARKDOWN_TYPE] as const;

const RECOVERY_TYPES = [MARKDOWN_TYPE, HTML_TYPE] as const;

const PAGE_CACHE_CONTROL = "public, max-age=0, s-maxage=600, stale-while-revalidate=86400";
export const DOCUMENT_CACHE_CONTROL =
  "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400";
const ERROR_CACHE_CONTROL = "no-store";

const MARKDOWN_CONTENT_TYPE = `${MARKDOWN_TYPE}; charset=utf-8`;

const DISCOVERY_LINK = `<${API_CATALOG.path}>; rel="api-catalog"; type="${API_CATALOG.mediaType}", <${AI_CATALOG.path}>; rel="ai-catalog"; type="${AI_CATALOG.mediaType}"`;
const HTML_LINK = `<${LANDING_PAGE_MARKDOWN.path}>; rel="alternate"; type="${LANDING_PAGE_MARKDOWN.mediaType}", <${LLMS_TXT_PROFILE.path}>; rel="describedby", ${DISCOVERY_LINK}`;
const MARKDOWN_LINK = `<${LLMS_TXT_PROFILE.path}>; rel="describedby", ${DISCOVERY_LINK}`;
const LANDING_MARKDOWN_LINK = `<${LANDING_PAGE.path}>; rel="canonical", ${MARKDOWN_LINK}`;

export function varyOn(headers: Headers, field: string) {
  const existing = headers.get("Vary");
  if (existing === null || existing.trim() === "") {
    headers.set("Vary", field);
    return;
  }
  const listed = existing.split(",").map((token) => token.trim().toLowerCase());
  if (listed.includes(field.toLowerCase()) || listed.includes("*")) {
    return;
  }
  headers.set("Vary", `${existing}, ${field}`);
}

export function varyOnAccept(headers: Headers) {
  varyOn(headers, "Accept");
}

function markdownResponse(
  body: string,
  init: { status: number; cacheControl: string },
  link = MARKDOWN_LINK,
) {
  return ((pinnedReturn: Response) => pinnedReturn)(
    new Response(body, {
      status: init.status,
      headers: {
        "Content-Type": MARKDOWN_CONTENT_TYPE,
        "Cache-Control": init.cacheControl,
        "X-Content-Type-Options": "nosniff",
        Link: link,
      },
    }),
  );
}

export function notAcceptableResponse(produces: readonly string[]) {
  return ((pinnedReturn: Response) => pinnedReturn)(
    new Response(`Not Acceptable\n\nAvailable: ${produces.join(", ")}\n`, {
      status: 406,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": ERROR_CACHE_CONTROL,
        "X-Content-Type-Options": "nosniff",
        Vary: "Accept",
      },
    }),
  );
}

const INLINE_SCRIPT_OPEN_TAG_RE = /<script\b([^>]*)>/gi;

export function generateCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function buildContentSecurityPolicy(nonce: string): string {
  return `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`;
}

export function injectCspNonceIntoHtml(html: string, nonce: string): string {
  return html.replace(INLINE_SCRIPT_OPEN_TAG_RE, (fullTag, rawAttrs: string) => {
    if (/\bsrc\s*=/i.test(rawAttrs)) {
      return fullTag;
    }
    if (/\bnonce\s*=/i.test(rawAttrs)) {
      return `<script${rawAttrs.replace(/\bnonce\s*=\s*"[^"]*"/i, `nonce="${nonce}"`)}>`;
    }
    return `<script${rawAttrs} nonce="${nonce}">`;
  });
}

function injectNonceIntoHtmlStream(
  body: ReadableStream<Uint8Array>,
  nonce: string,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffered = "";
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk) {
      buffered += decoder.decode(chunk, { stream: true });
    },
    flush(controller) {
      buffered += decoder.decode();
      if (buffered.length > 0) {
        controller.enqueue(encoder.encode(injectCspNonceIntoHtml(buffered, nonce)));
      }
    },
  });
  return body.pipeThrough(transform);
}

function applyStaticSecurityHeaders(headers: Headers) {
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.delete("Content-Security-Policy-Report-Only");
}

function applySecurityHeaders(headers: Headers, nonce: string) {
  applyStaticSecurityHeaders(headers);
  headers.set("Content-Security-Policy", buildContentSecurityPolicy(nonce));
}

const NO_VALIDATORS: ConditionalHeaders = { ifNoneMatch: null, ifModifiedSince: null };

function homeMarkdown(
  acceptLanguage: string | null,
  vary: readonly string[],
  conditional: ConditionalHeaders,
) {
  const language = negotiateProgrammingLanguage(acceptLanguage, FETCH_MARKDOWN_LANGUAGES);
  const varyHeader = vary.join(", ");
  const cached = conditionalResponse(conditional, revisionFor("landing"), {
    variant: language,
    honorModifiedSince: false,
    cacheControl: PAGE_CACHE_CONTROL,
    vary: varyHeader,
    extra: (headers) => {
      headers.set("Link", LANDING_MARKDOWN_LINK);
    },
  });
  if (cached !== null) {
    return ((pinnedReturn: Response) => pinnedReturn)(cached);
  }
  const response = markdownResponse(
    renderHomeMarkdown(language),
    { status: 200, cacheControl: PAGE_CACHE_CONTROL },
    LANDING_MARKDOWN_LINK,
  );
  for (const field of vary) {
    varyOn(response.headers, field);
  }
  applyRevisionHeaders(response.headers, revisionFor("landing"), language);
  return ((pinnedReturn: Response) => pinnedReturn)(response);
}

export function homeMarkdownResponse(
  acceptLanguage: string | null,
  conditional: ConditionalHeaders = NO_VALIDATORS,
) {
  return ((pinnedReturn: Response) => pinnedReturn)(
    homeMarkdown(acceptLanguage, ["Accept", "Accept-Language"], conditional),
  );
}

export function homeMarkdownDocumentResponse(
  acceptLanguage: string | null,
  conditional: ConditionalHeaders = NO_VALIDATORS,
) {
  return ((pinnedReturn: Response) => pinnedReturn)(
    homeMarkdown(acceptLanguage, ["Accept-Language"], conditional),
  );
}

export function agentInstructionsResponse(conditional: ConditionalHeaders = NO_VALIDATORS) {
  const revision = revisionFor("agents");
  const cached = conditionalResponse(conditional, revision, {
    honorModifiedSince: true,
    cacheControl: DOCUMENT_CACHE_CONTROL,
    extra: (headers) => {
      headers.set("Link", MARKDOWN_LINK);
      headers.set("X-Content-Type-Options", "nosniff");
    },
  });
  if (cached !== null) {
    return ((pinnedReturn: Response) => pinnedReturn)(cached);
  }
  const response = markdownResponse(renderAgentInstructionsMarkdown(), {
    status: 200,
    cacheControl: DOCUMENT_CACHE_CONTROL,
  });
  applyRevisionHeaders(response.headers, revision);
  return ((pinnedReturn: Response) => pinnedReturn)(response);
}

export function llmsProfileResponse(conditional: ConditionalHeaders = NO_VALIDATORS) {
  const revision = revisionFor("llms");
  const cached = conditionalResponse(conditional, revision, {
    honorModifiedSince: true,
    cacheControl: DOCUMENT_CACHE_CONTROL,
    extra: (headers) => {
      headers.set("X-Content-Type-Options", "nosniff");
    },
  });
  if (cached !== null) {
    return ((pinnedReturn: Response) => pinnedReturn)(cached);
  }
  const response = new Response(renderLlmsTxt(), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": DOCUMENT_CACHE_CONTROL,
      "X-Content-Type-Options": "nosniff",
    },
  });
  applyRevisionHeaders(response.headers, revision);
  return ((pinnedReturn: Response) => pinnedReturn)(response);
}

let cachedOpenApiJson: string | undefined;

function openApiJsonBody() {
  cachedOpenApiJson ??= JSON.stringify(renderOpenApiDocument());
  return ((pinnedReturn: string) => pinnedReturn)(cachedOpenApiJson);
}

export function openApiResponse(conditional: ConditionalHeaders = NO_VALIDATORS) {
  const revision = revisionFor("openapi");
  const cached = conditionalResponse(conditional, revision, {
    honorModifiedSince: true,
    cacheControl: DOCUMENT_CACHE_CONTROL,
    extra: (headers) => {
      headers.set("X-Content-Type-Options", "nosniff");
    },
  });
  if (cached !== null) {
    return ((pinnedReturn: Response) => pinnedReturn)(cached);
  }
  const headers = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": DOCUMENT_CACHE_CONTROL,
    "X-Content-Type-Options": "nosniff",
  });
  applyRevisionHeaders(headers, revision);
  return ((pinnedReturn: Response) => pinnedReturn)(new Response(openApiJsonBody(), { headers }));
}

export function sitemapResponse(
  conditional: ConditionalHeaders = NO_VALIDATORS,
  origin: string = SITE_ORIGIN,
) {
  const manifest = getContentRevisionManifest();
  const revision = manifest.sitemap;
  const cached = conditionalResponse(conditional, revision, { honorModifiedSince: true });
  if (cached !== null) {
    cached.headers.set("Content-Type", "application/xml; charset=utf-8");
    return ((pinnedReturn: Response) => pinnedReturn)(cached);
  }
  const response = new Response(
    renderSitemapXml((pathname) => lastmodForSitemapPath(pathname, manifest), origin),
    {
      headers: { "Content-Type": "application/xml; charset=utf-8" },
    },
  );
  applyRevisionHeaders(response.headers, revision);
  return ((pinnedReturn: Response) => pinnedReturn)(response);
}

export function negotiateHomeRequest(
  accept: string | null,
  acceptLanguage: string | null,
  conditional: ConditionalHeaders = NO_VALIDATORS,
) {
  const chosen = negotiateType(accept, PAGE_TYPES);
  if (chosen === null) {
    return ((pinnedReturn: Response | null) => pinnedReturn)(notAcceptableResponse(PAGE_TYPES));
  }
  if (chosen === MARKDOWN_TYPE) {
    return ((pinnedReturn: Response | null) => pinnedReturn)(
      homeMarkdownResponse(acceptLanguage, conditional),
    );
  }
  return ((pinnedReturn: Response | null) => pinnedReturn)(null);
}

export function landingHtmlConditional(ifNoneMatch: string | null, ifModifiedSince: string | null) {
  const hasNoneMatch = ifNoneMatch !== null && ifNoneMatch.trim() !== "";
  const hasModifiedSince = ifModifiedSince !== null && ifModifiedSince.trim() !== "";
  if (!hasNoneMatch && !hasModifiedSince) {
    return ((pinnedReturn: Response | null) => pinnedReturn)(null);
  }
  return ((pinnedReturn: Response | null) => pinnedReturn)(
    conditionalResponse({ ifNoneMatch, ifModifiedSince }, revisionFor("landingHtml"), {
      honorModifiedSince: true,
      cacheControl: PAGE_CACHE_CONTROL,
      vary: "Accept",
      extra: (headers) => {
        headers.set("Link", HTML_LINK);
        applyStaticSecurityHeaders(headers);
      },
    }),
  );
}

export function conditionalHeaders(request: Request) {
  return ((pinnedReturn: ConditionalHeaders) => pinnedReturn)({
    ifNoneMatch: request.headers.get("If-None-Match"),
    ifModifiedSince: request.headers.get("If-Modified-Since"),
  });
}

function withNonceHtmlHeaders(
  response: Response,
  apply: (headers: Headers, nonce: string) => void,
) {
  const nonce = generateCspNonce();
  const headers = new Headers(response.headers);
  headers.delete("Content-Length");
  apply(headers, nonce);
  const body = response.body === null ? null : injectNonceIntoHtmlStream(response.body, nonce);
  return ((pinnedReturn: Response) => pinnedReturn)(
    new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }),
  );
}

export function decorateHtmlResponse(response: Response) {
  return ((pinnedReturn: Response) => pinnedReturn)(
    withNonceHtmlHeaders(response, (headers, nonce) => {
      varyOnAccept(headers);
      headers.set("Link", HTML_LINK);
      applySecurityHeaders(headers, nonce);
      if (!headers.has("Cache-Control")) {
        headers.set("Cache-Control", PAGE_CACHE_CONTROL);
      }
      if (response.status === 200) {
        applyRevisionHeaders(headers, revisionFor("landingHtml"));
      }
    }),
  );
}

export function notFoundResponse(pathname: string, accept: string | null, rendered: Response) {
  const chosen = negotiateType(accept, RECOVERY_TYPES);
  if (chosen === null) {
    return ((pinnedReturn: Response) => pinnedReturn)(notAcceptableResponse(RECOVERY_TYPES));
  }
  if (chosen === MARKDOWN_TYPE) {
    const response = markdownResponse(renderNotFoundMarkdown(pathname), {
      status: 404,
      cacheControl: ERROR_CACHE_CONTROL,
    });
    varyOnAccept(response.headers);
    return ((pinnedReturn: Response) => pinnedReturn)(response);
  }
  return ((pinnedReturn: Response) => pinnedReturn)(
    withNonceHtmlHeaders(rendered, (headers, nonce) => {
      varyOnAccept(headers);
      headers.set("Link", HTML_LINK);
      applySecurityHeaders(headers, nonce);
      headers.set("Cache-Control", ERROR_CACHE_CONTROL);
    }),
  );
}
