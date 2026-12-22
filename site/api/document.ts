import { dispatchDocumentQuery } from "../lib/vercelAdapter.ts";

function handle(request: Request) {
  return dispatchDocumentQuery(request);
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
