import { createFileRoute } from "@tanstack/react-router";
import { siteManifestResponse } from "@/lib/seo";

export const Route = createFileRoute("/site.webmanifest")({
  server: {
    handlers: {
      GET: () => siteManifestResponse(),
    },
  },
});
