import { conditionalHeaders, negotiateHomeRequest } from "../lib/siteHttp.ts";

export function GET(request: Request) {
  const url = new URL(request.url);
  const response = negotiateHomeRequest(
    request.headers.get("Accept"),
    request.headers.get("Accept-Language"),
    conditionalHeaders(request),
  );
  if (response === null) {
    return Response.redirect(new URL(url.pathname, url.origin), 307);
  }
  return response;
}
