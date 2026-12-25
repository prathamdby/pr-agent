import { ALTERNATIVE_ROWS, FAQ_ITEMS, FEATURES } from "./content.ts";
import {
  ALTERNATE_NAMES,
  AUTHOR_URL,
  OG_IMAGE,
  ORGANIZATION_ID,
  PRODUCT_NAME,
  SEO_DESCRIPTION,
  SOFTWARE_ID,
} from "./seo.ts";
import { KNOWLEDGE_QUERY_TEXT } from "./agentResources.ts";
import { REPO_URL, SITE_ORIGIN, X_URL } from "./site.ts";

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

export function renderJsonLdScript(landingRevisedAt?: string): string {
  const payload = {
    "@context": "https://schema.org",
    "@graph": jsonLdGraphs(landingRevisedAt).map((node) => {
      const { "@context": _ctx, ...rest } = node as {
        "@context"?: string;
        [key: string]: unknown;
      };
      return rest;
    }),
  };
  return `<script type="application/ld+json">${JSON.stringify(payload)}</script>`;
}
