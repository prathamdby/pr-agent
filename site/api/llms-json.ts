import { llmsQueryResponse } from "../lib/llmsHttp.ts";
import { headResponse } from "../lib/siteHttp.ts";

export function GET(request: Request) {
  return llmsQueryResponse(request, "json");
}

export function HEAD(request: Request) {
  return headResponse(request, GET);
}
