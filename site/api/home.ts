import { readBuiltHtml } from "../lib/staticHtml.ts";
import {
  conditionalHeaders,
  decorateHtmlResponse,
  headResponse,
  landingHtmlConditional,
  negotiateHomeRequest,
} from "../lib/siteHttp.ts";

export function GET(request: Request) {
  const url = new URL(request.url);
  const conditional = conditionalHeaders(request);
  const negotiated = negotiateHomeRequest(
    request.headers.get("Accept"),
    request.headers.get("Accept-Language"),
    conditional,
  );
  if (negotiated !== null) {
    return negotiated;
  }
  const notModified = landingHtmlConditional(conditional.ifNoneMatch, conditional.ifModifiedSince);
  if (notModified !== null) {
    return notModified;
  }
  const html = readBuiltHtml("index.html");
  if (html === null) {
    return Response.redirect(new URL("/index.html", url.origin), 307);
  }
  return decorateHtmlResponse(
    new Response(html, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    }),
  );
}

export function HEAD(request: Request) {
  return headResponse(request, GET);
}
