import { conditionalHeaders, headResponse, homeMarkdownDocumentResponse } from "../lib/siteHttp.ts";

export function GET(request: Request) {
  return homeMarkdownDocumentResponse(
    request.headers.get("Accept-Language"),
    conditionalHeaders(request),
  );
}

export function HEAD(request: Request) {
  return headResponse(request, GET);
}
