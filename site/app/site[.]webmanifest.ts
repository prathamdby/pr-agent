import { createFileRoute } from "@tanstack/react-router";
import { PRODUCT_NAME, SEO_DESCRIPTION } from "@/lib/seo";

const MANIFEST = JSON.stringify(
  {
    name: PRODUCT_NAME,
    short_name: PRODUCT_NAME,
    description: SEO_DESCRIPTION,
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#ffffff",
    icons: [
      { src: "/favicon.png", sizes: "32x32", type: "image/png" },
      { src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png", purpose: "any" },
    ],
  },
  null,
  2,
);

export const Route = createFileRoute("/site.webmanifest")({
  server: {
    handlers: {
      GET: () =>
        new Response(`${MANIFEST}\n`, {
          headers: {
            "Content-Type": "application/manifest+json; charset=utf-8",
            "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
          },
        }),
    },
  },
});
