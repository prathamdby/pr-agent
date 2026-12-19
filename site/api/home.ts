import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  conditionalHeaders,
  decorateHtmlResponse,
  landingHtmlConditional,
  negotiateHomeRequest,
} from "../lib/siteHttp.ts";

let landingHtmlCache: string | null | undefined;

function landingHtml() {
  if (landingHtmlCache !== undefined) {
    return landingHtmlCache;
  }
  const candidates = [
    fileURLToPath(new URL("../dist/index.html", import.meta.url)),
    path.join(process.cwd(), "dist", "index.html"),
    path.join(process.cwd(), "site", "dist", "index.html"),
  ];
  for (const candidate of candidates) {
    try {
      landingHtmlCache = readFileSync(candidate, "utf8");
      return landingHtmlCache;
    } catch {
      continue;
    }
  }
  landingHtmlCache = null;
  return null;
}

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
  const html = landingHtml();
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
