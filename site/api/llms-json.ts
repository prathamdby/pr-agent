import { dispatchFixedPath } from "../lib/vercelAdapter.ts";

function handle(request: Request) {
  return dispatchFixedPath(request, "/llms/json");
}

export {
  handle as GET,
  handle as HEAD,
  handle as POST,
  handle as PUT,
  handle as PATCH,
  handle as DELETE,
  handle as OPTIONS,
};
