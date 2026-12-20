import { llmsQueryResponse } from "../lib/llmsHttp.ts";

export function GET(request: Request) {
  return llmsQueryResponse(request, "json");
}
