import { handleNotFoundRequest, handleSiteRequest } from "./routeDispatcher.ts";
import { DOCUMENT_ROUTES_BY_KEY, type HtmlDocuments } from "./routeManifest.ts";
import { builtHtmlDocuments } from "./staticHtml.ts";

type DuplexRequestInit = RequestInit & { duplex?: "half" };

function buildForwardedRequest(request: Request, targetUrl: string): Request {
  const method = request.method.toUpperCase();
  const init: DuplexRequestInit = {
    method,
    headers: new Headers(request.headers),
  };
  if (method !== "GET" && method !== "HEAD" && request.body !== null) {
    init.body = request.body;
    init.duplex = "half";
  }
  return new Request(targetUrl, init);
}

export function extractRawQueryParam(search: string, key: string): string | null {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  if (raw === "") {
    return null;
  }
  for (const part of raw.split("&")) {
    const eq = part.indexOf("=");
    const name = eq === -1 ? part : part.slice(0, eq);
    if (name === key) {
      return eq === -1 ? "" : part.slice(eq + 1);
    }
  }
  return null;
}

export function dispatchFixedPath(
  request: Request,
  publicPathname: string,
  documents: HtmlDocuments = builtHtmlDocuments(),
): Promise<Response> {
  const url = new URL(request.url);
  const forwarded = buildForwardedRequest(request, `${url.origin}${publicPathname}${url.search}`);
  return handleSiteRequest(forwarded, documents);
}

export function dispatchDocumentQuery(
  request: Request,
  documents: HtmlDocuments = builtHtmlDocuments(),
): Promise<Response> {
  const url = new URL(request.url);
  const name = url.searchParams.get("doc") ?? "";
  const route = DOCUMENT_ROUTES_BY_KEY.get(name);
  if (route === undefined) {
    return handleNotFoundRequest(request, url.pathname, documents);
  }
  return dispatchFixedPath(request, route.pathname, documents);
}

export function dispatchNotFoundQuery(
  request: Request,
  documents: HtmlDocuments = builtHtmlDocuments(),
): Promise<Response> {
  const url = new URL(request.url);
  const rawCaptured = extractRawQueryParam(url.search, "path");
  const pathname = rawCaptured === null ? url.pathname : `/${rawCaptured.replace(/^\/+/, "")}`;
  return handleNotFoundRequest(request, pathname, documents);
}
