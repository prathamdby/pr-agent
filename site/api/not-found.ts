import { headResponse, notFoundResponse } from "../lib/siteHttp.ts";
import { readBuiltHtml } from "../lib/staticHtml.ts";

const FALLBACK_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="robots" content="noindex, follow"/><title>404 Not Found</title></head><body><main id="main-content"><h1>404 Not Found</h1></main></body></html>';

export function GET(request: Request) {
  const url = new URL(request.url);
  const captured = url.searchParams.get("path");
  const pathname = captured === null ? url.pathname : `/${captured.replace(/^\/+/, "")}`;
  const fallback = new Response(readBuiltHtml("404.html") ?? FALLBACK_HTML, {
    status: 404,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
  return notFoundResponse(pathname, request.headers.get("Accept"), fallback);
}

export function HEAD(request: Request) {
  return headResponse(request, GET);
}
