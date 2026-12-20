import { mcpMethodNotAllowed, mcpPostResponse } from "../lib/mcpServer.ts";

export function POST(request: Request) {
  return mcpPostResponse(request);
}

export function GET() {
  return mcpMethodNotAllowed();
}

export function HEAD() {
  return mcpMethodNotAllowed();
}
