import { queryOptions } from "@tanstack/react-query";
import { PROVIDER_MARKS } from "../components/provider-logos.tsx";
import {
  ALTERNATIVE_ROWS,
  APP_FIELDS,
  CAPABILITIES,
  COMPARISON_CRITERIA,
  COMPOSE_SNIPPET,
  ENV_SNIPPET,
  FAQ_ITEMS,
  FEATURES,
  HERO_CTA_NOTE,
  HERO_HEADING,
  HERO_HEADING_PILL,
  HERO_SUPPORT,
  PRICING_PLANS,
  QUICKSTART_HEADING,
  QUICKSTART_INTRO,
  QUICKSTART_STEPS,
  SLASH_COMMANDS,
} from "./content.ts";

const STATIC = { staleTime: "static", gcTime: Infinity } as const;

export const heroQuery = queryOptions({
  queryKey: ["resource", "hero"],
  queryFn: async () => ({
    heading: HERO_HEADING,
    pill: HERO_HEADING_PILL,
    support: HERO_SUPPORT,
    note: HERO_CTA_NOTE,
  }),
  ...STATIC,
});

export const providersQuery = queryOptions({
  queryKey: ["resource", "providers"],
  queryFn: async () => ({ marks: PROVIDER_MARKS }),
  ...STATIC,
});

export const featuresQuery = queryOptions({
  queryKey: ["resource", "features"],
  queryFn: async () => FEATURES,
  ...STATIC,
});

export const capabilitiesQuery = queryOptions({
  queryKey: ["resource", "capabilities"],
  queryFn: async () => CAPABILITIES,
  ...STATIC,
});

export const pricingQuery = queryOptions({
  queryKey: ["resource", "pricing"],
  queryFn: async () => PRICING_PLANS,
  ...STATIC,
});

export const alternativesQuery = queryOptions({
  queryKey: ["resource", "alternatives"],
  queryFn: async () => ({
    rows: ALTERNATIVE_ROWS,
    criteria: COMPARISON_CRITERIA,
  }),
  ...STATIC,
});

export const faqQuery = queryOptions({
  queryKey: ["resource", "faq"],
  queryFn: async () => FAQ_ITEMS,
  ...STATIC,
});

export const usageQuery = queryOptions({
  queryKey: ["resource", "usage"],
  queryFn: async () => ({
    heading: QUICKSTART_HEADING,
    intro: QUICKSTART_INTRO,
    steps: QUICKSTART_STEPS,
    fields: APP_FIELDS,
    commands: SLASH_COMMANDS,
    compose: COMPOSE_SNIPPET,
    env: ENV_SNIPPET,
  }),
  ...STATIC,
});

export const criticalQueries = [heroQuery] as const;
export const secondaryQueries = [
  providersQuery,
  featuresQuery,
  capabilitiesQuery,
  pricingQuery,
  alternativesQuery,
  faqQuery,
  usageQuery,
] as const;
export const allQueries = [...criticalQueries, ...secondaryQueries] as const;
