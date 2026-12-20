import { conditionalHeaders, homeMarkdownDocumentResponse } from "../lib/siteHttp.ts";

export function GET(request: Request) {
  return homeMarkdownDocumentResponse(
    request.headers.get("Accept-Language"),
    conditionalHeaders(request),
  );
}
