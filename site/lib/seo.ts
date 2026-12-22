import {
  AI_CATALOG,
  API_CATALOG,
  KNOWLEDGE_QUERY_TEXT,
  LANDING_PAGE_MARKDOWN,
  LLMS_TXT_PROFILE,
  resourceUrl,
} from "./agentResources.ts";
import { ALTERNATIVE_ROWS, FAQ_ITEMS, FEATURES, HERO_HEADING } from "./content.ts";
import { REPO_URL, SITE_ORIGIN, X_HANDLE, X_URL } from "./site.ts";

export const PRODUCT_NAME = "PR Agent";

const SITE_ROOT = `${SITE_ORIGIN}/`;
const OG_IMAGE = `${SITE_ORIGIN}/og-image.png`;
const ROBOTS_INDEX = "index, follow, max-video-preview:-1, max-image-preview:large, max-snippet:-1";
const ROBOTS_NOINDEX = "noindex, follow";
const AUTHOR_URL = "https://github.com/prathamdby";

const ORGANIZATION_ID = `${SITE_ORIGIN}/#organization`;
const SOFTWARE_ID = `${SITE_ORIGIN}/#software`;
const ALTERNATE_NAMES = ["pr-agent", "PR Agent by prathamdby"];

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

function softwareApplicationJsonLd() {
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    "@id": SOFTWARE_ID,
    name: PRODUCT_NAME,
    alternateName: ALTERNATE_NAMES,
    applicationCategory: "DeveloperApplication",
    applicationSubCategory: "AI Code Review",
    operatingSystem: "Linux, Docker",
    description: SEO_DESCRIPTION,
    url: SITE_ORIGIN,
    downloadUrl: REPO_URL,
    codeRepository: REPO_URL,
    softwareVersion: "0.1.0",
    license: "https://opensource.org/licenses/MIT",
    featureList: FEATURES.map((feature) => feature.summary),
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
      description: "MIT-licensed software. No per-seat fee from PR Agent.",
    },
    author: {
      "@id": ORGANIZATION_ID,
    },
    sameAs: [REPO_URL],
    screenshot: OG_IMAGE,
  };
}

function faqPageJsonLd() {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    "@id": `${SITE_ORIGIN}/#faq`,
    mainEntity: FAQ_ITEMS.map((item) => ({
      "@type": "Question",
      name: item.question,
      acceptedAnswer: {
        "@type": "Answer",
        text: item.answer,
      },
    })),
  };
}

function itemListJsonLd() {
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    "@id": `${SITE_ORIGIN}/#alternatives`,
    name: "AI code review tools compared to PR Agent",
    description:
      "How PR Agent compares to CodeRabbit, Greptile, Cursor Bugbot, and Macroscope for self-hosted GitHub pull request review.",
    itemListElement: ALTERNATIVE_ROWS.map((row, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: row.name,
      description: `${row.deployment}. ${row.differentiator}`,
    })),
  };
}

declare const LANDING_REVISED_AT: string | undefined;

function buildLandingRevisedAt() {
  return typeof LANDING_REVISED_AT === "string" && LANDING_REVISED_AT.length > 0
    ? LANDING_REVISED_AT
    : undefined;
}

export function jsonLdGraphs(landingRevisedAt?: string) {
  const dateModified = landingRevisedAt ?? buildLandingRevisedAt();
  return [
    softwareApplicationJsonLd(),
    {
      "@context": "https://schema.org",
      "@type": "WebSite",
      "@id": `${SITE_ORIGIN}/#website`,
      name: PRODUCT_NAME,
      alternateName: ALTERNATE_NAMES,
      description: SEO_DESCRIPTION,
      url: SITE_ORIGIN,
      inLanguage: "en",
      ...(dateModified !== undefined ? { dateModified } : {}),
      about: { "@id": SOFTWARE_ID },
      publisher: { "@id": ORGANIZATION_ID },
      sameAs: [REPO_URL],
      potentialAction: {
        "@type": "SearchAction",
        target: {
          "@type": "EntryPoint",
          urlTemplate: `${SITE_ORIGIN}${KNOWLEDGE_QUERY_TEXT.path}{search_term_string}`,
        },
        "query-input": "required name=search_term_string",
      },
    },
    {
      "@context": "https://schema.org",
      "@type": "Organization",
      "@id": ORGANIZATION_ID,
      name: "prathamdby",
      url: AUTHOR_URL,
      logo: `${SITE_ORIGIN}/apple-touch-icon.png`,
      sameAs: [REPO_URL, SITE_ORIGIN, X_URL],
    },
    faqPageJsonLd(),
    itemListJsonLd(),
  ];
}
