import contentRevision from "../content-revision.json" with { type: "json" };
import { KNOWLEDGE_QUERY_TEXT } from "./agentResources.ts";
import { ALTERNATIVE_ROWS, FAQ_ITEMS, FEATURES } from "./content.ts";
import { REPO_URL, SITE_ORIGIN, X_URL } from "./site.ts";

export const PRODUCT_NAME = "PR Agent";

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

function softwareApplicationJsonLd(origin: string) {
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
    url: origin,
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
    screenshot: `${origin}/og-image.png`,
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

export function jsonLdGraphs(origin: string) {
  return [
    softwareApplicationJsonLd(origin),
    {
      "@context": "https://schema.org",
      "@type": "WebSite",
      "@id": `${SITE_ORIGIN}/#website`,
      name: PRODUCT_NAME,
      alternateName: ALTERNATE_NAMES,
      description: SEO_DESCRIPTION,
      url: origin,
      inLanguage: "en",
      dateModified: contentRevision.landing.revisedAt,
      about: { "@id": SOFTWARE_ID },
      publisher: { "@id": ORGANIZATION_ID },
      sameAs: [REPO_URL],
      potentialAction: {
        "@type": "SearchAction",
        target: {
          "@type": "EntryPoint",
          urlTemplate: `${origin}${KNOWLEDGE_QUERY_TEXT.path}{search_term_string}`,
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
