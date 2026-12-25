import {
  AI_CATALOG,
  API_CATALOG,
  LANDING_PAGE_MARKDOWN,
  LLMS_TXT_PROFILE,
  resourceUrl,
} from "./agentResources.ts";
import { HERO_HEADING } from "./heroContent.ts";
import { SITE_ORIGIN, X_HANDLE } from "./site.ts";

export const PRODUCT_NAME = "PR Agent";

const SITE_ROOT = `${SITE_ORIGIN}/`;
export const OG_IMAGE = `${SITE_ORIGIN}/og-image.png`;
const ROBOTS_INDEX = "index, follow, max-video-preview:-1, max-image-preview:large, max-snippet:-1";
const ROBOTS_NOINDEX = "noindex, follow";
export const AUTHOR_URL = "https://github.com/prathamdby";

export const ORGANIZATION_ID = `${SITE_ORIGIN}/#organization`;
export const SOFTWARE_ID = `${SITE_ORIGIN}/#software`;
export const ALTERNATE_NAMES = ["pr-agent", "PR Agent by prathamdby"];

export const SEO_TITLE = "PR Agent by prathamdby | Self-hosted AI review for GitHub";

export const SEO_DESCRIPTION =
  "AI PR reviews for GitHub pull requests on your servers. MIT-licensed, no per-seat fee, deploy with Docker Compose, and bring your own model keys.";

export const SEO_KEYWORDS = [
  "AI PR reviews",
  "PR Agent",
  "AI code review",
  "AI pull request review",
  "self-hosted code review",
  "GitHub code review bot",
  "GitHub App code review",
  "open source code review",
  "CodeRabbit alternative",
  "Greptile alternative",
  "Cursor Bugbot alternative",
  "Macroscope alternative",
  "self-hosted CodeRabbit",
  "automated PR review",
  "AI PR reviewer",
  "pull request automation",
  "code review automation",
  "security code review",
  "PR description generator",
  "Docker code review",
];

export function isNotFoundMatch(matches: ReadonlyArray<{ _notFound?: boolean; status?: string }>) {
  return matches.some((match) => match["_notFound"] === true || match.status === "notFound");
}

export function seoHead(notFound: boolean, stylesheetHref: string) {
  return {
    meta: [
      { charSet: "utf-8" as const },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1",
      },
      { title: SEO_TITLE },
      {
        name: "description",
        content: SEO_DESCRIPTION,
      },
      {
        name: "keywords",
        content: SEO_KEYWORDS.join(", "),
      },
      {
        name: "application-name",
        content: PRODUCT_NAME,
      },
      {
        name: "theme-color",
        content: "#ffffff",
      },
      {
        name: "robots",
        content: notFound ? ROBOTS_NOINDEX : ROBOTS_INDEX,
      },
      {
        property: "og:title",
        content: SEO_TITLE,
      },
      {
        property: "og:description",
        content: SEO_DESCRIPTION,
      },
      {
        property: "og:type",
        content: "website",
      },
      ...(notFound
        ? []
        : [
            {
              property: "og:url",
              content: SITE_ROOT,
            },
          ]),
      {
        property: "og:site_name",
        content: PRODUCT_NAME,
      },
      {
        property: "og:locale",
        content: "en_US",
      },
      {
        property: "og:image",
        content: OG_IMAGE,
      },
      {
        property: "og:image:type",
        content: "image/png",
      },
      {
        property: "og:image:width",
        content: "1200",
      },
      {
        property: "og:image:height",
        content: "630",
      },
      {
        property: "og:image:alt",
        content: HERO_HEADING,
      },
      {
        name: "twitter:card",
        content: "summary_large_image",
      },
      {
        name: "twitter:site",
        content: X_HANDLE,
      },
      {
        name: "twitter:creator",
        content: X_HANDLE,
      },
      {
        name: "twitter:title",
        content: SEO_TITLE,
      },
      {
        name: "twitter:description",
        content: SEO_DESCRIPTION,
      },
      {
        name: "twitter:image",
        content: OG_IMAGE,
      },
      {
        name: "twitter:image:alt",
        content: HERO_HEADING,
      },
    ],
    links: [
      {
        rel: "preload",
        href: "/fonts/Allo-Variable.woff2",
        as: "font",
        type: "font/woff2",
        crossOrigin: "anonymous" as const,
      },
      {
        rel: "stylesheet",
        href: stylesheetHref,
      },
      ...(notFound
        ? []
        : [
            {
              rel: "canonical",
              href: SITE_ROOT,
            },
          ]),
      {
        rel: "icon",
        href: "/favicon.png",
        type: "image/png",
        sizes: "32x32",
      },
      {
        rel: "apple-touch-icon",
        href: "/apple-touch-icon.png",
        sizes: "180x180",
      },
      {
        rel: "manifest",
        href: "/site.webmanifest",
      },
      {
        rel: "alternate",
        type: LANDING_PAGE_MARKDOWN.mediaType,
        href: resourceUrl(LANDING_PAGE_MARKDOWN, SITE_ORIGIN),
        title: LANDING_PAGE_MARKDOWN.title,
      },
      {
        rel: "describedby",
        type: LLMS_TXT_PROFILE.mediaType,
        href: resourceUrl(LLMS_TXT_PROFILE, SITE_ORIGIN),
        title: LLMS_TXT_PROFILE.title,
      },
      {
        rel: "api-catalog",
        type: API_CATALOG.mediaType,
        href: API_CATALOG.path,
      },
      {
        rel: "ai-catalog",
        type: AI_CATALOG.mediaType,
        href: AI_CATALOG.path,
      },
    ],
  };
}

export function siteManifest() {
  return {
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
  };
}

export function siteManifestResponse() {
  return new Response(`${JSON.stringify(siteManifest(), null, 2)}\n`, {
    headers: {
      "Content-Type": "application/manifest+json; charset=utf-8",
      "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
    },
  });
}
