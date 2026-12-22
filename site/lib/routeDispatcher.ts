import { negotiateType } from "./accept.ts";
import { mcpMethodNotAllowed } from "./mcpServer.ts";
import {
  FALLBACK_ROUTE,
  INLINE_NOT_FOUND_HTML,
  resolveHtmlDocument,
  SITE_ROUTES_BY_PATH,
  type HtmlDocuments,
  type HttpMethod,
} from "./routeManifest.ts";
import { notFoundResponse } from "./siteHttp.ts";

const RECOVERY_TYPES = ["text/markdown", "text/html"] as const;

function methodNotAllowedResponse(allowed: readonly HttpMethod[]) {
  return new Response(`Method Not Allowed\n\nAllowed: ${allowed.join(", ")}\n`, {
    status: 405,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      Allow: allowed.join(", "),
    },
  });
}

async function finalizeResponse(method: string, response: Response): Promise<Response> {
  if (method !== "HEAD") {
    return response;
  }
  await response.body?.cancel();
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
  });
}

function isAllowedMethod(allowed: readonly HttpMethod[], method: string): method is HttpMethod {
  return (allowed as readonly string[]).includes(method);
}

async function renderNotFound(
  pathname: string,
  accept: string | null,
  documents: HtmlDocuments,
): Promise<Response> {
  const chosen = negotiateType(accept, RECOVERY_TYPES);
  const html =
    chosen === "text/html"
      ? ((await resolveHtmlDocument(documents.notFound)) ?? INLINE_NOT_FOUND_HTML)
      : "";
  const rendered = new Response(html, {
    status: 404,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
  return notFoundResponse(pathname, accept, rendered);
}

export async function handleNotFoundRequest(
  request: Request,
  pathname: string,
  documents: HtmlDocuments,
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (!isAllowedMethod(FALLBACK_ROUTE.methods, method)) {
    return finalizeResponse(method, methodNotAllowedResponse(FALLBACK_ROUTE.methods));
  }
  const response = await renderNotFound(pathname, request.headers.get("Accept"), documents);
  return finalizeResponse(method, response);
}

export type SiteDispatchOptions = {
  readonly skipHtmlConditional?: boolean;
};

function requestWithoutConditionals(request: Request): Request {
  const headers = new Headers(request.headers);
  headers.delete("If-None-Match");
  headers.delete("If-Modified-Since");
  return new Request(request.url, { method: request.method, headers });
}

export async function handleSiteRequest(
  request: Request,
  documents: HtmlDocuments,
  options?: SiteDispatchOptions,
): Promise<Response> {
  const url = new URL(request.url);
  const route = SITE_ROUTES_BY_PATH.get(url.pathname);
  const method = request.method.toUpperCase();

  if (route === undefined) {
    return handleNotFoundRequest(request, url.pathname, documents);
  }

  if (!isAllowedMethod(route.methods, method)) {
    const response =
      route.kind === "mcp" ? mcpMethodNotAllowed() : methodNotAllowedResponse(route.methods);
    return finalizeResponse(method, response);
  }

  const effectiveRequest =
    options?.skipHtmlConditional === true &&
    route.kind === "home" &&
    negotiateType(request.headers.get("Accept"), ["text/html", "text/markdown"]) === "text/html"
      ? requestWithoutConditionals(request)
      : request;

  const response = await route.handle(effectiveRequest, documents);
  return finalizeResponse(method, response);
}
