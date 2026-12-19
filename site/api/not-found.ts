import { notFoundResponse } from "../lib/siteHttp.ts";

const FALLBACK_HTML = new Response(
  '<!doctype html><html lang="en"><head><meta charset="utf-8"/><title>404 Not Found</title></head><body><main id="main-content"><h1>404 Not Found</h1></main></body></html>',
  { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } },
);

export function GET(request: Request) {
  const url = new URL(request.url);
  const captured = url.searchParams.get("path");
  const pathname = captured === null ? url.pathname : `/${captured.replace(/^\/+/, "")}`;
  return notFoundResponse(pathname, request.headers.get("Accept"), FALLBACK_HTML);
}
