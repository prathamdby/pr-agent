export const sectionLoaders = {
  providers: () => import("@/components/providers"),
  features: () => import("@/components/features"),
  examples: () => import("@/components/use-cases"),
  capabilities: () => import("@/components/capabilities"),
  pricing: () => import("@/components/pricing"),
  alternatives: () => import("@/components/alternatives"),
  faq: () => import("@/components/faq"),
  usage: () => import("@/components/quickstart"),
  cta: () => import("@/components/cta-banner"),
  footer: () => import("@/components/footer"),
} as const;

export type SectionId = keyof typeof sectionLoaders;

const HASH_TO_SECTION: Record<string, SectionId> = {
  providers: "providers",
  features: "features",
  examples: "examples",
  capabilities: "capabilities",
  pricing: "pricing",
  alternatives: "alternatives",
  faq: "faq",
  usage: "usage",
};

const inflight = new Map<SectionId, Promise<unknown>>();
const opened = new Set<SectionId>();
const listeners = new Set<(id: SectionId) => void>();

function openSection(id: SectionId) {
  if (opened.has(id)) {
    return;
  }
  opened.add(id);
  listeners.forEach((listener) => {
    listener(id);
  });
}

export function onSectionPrefetch(listener: (id: SectionId) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isSectionOpen(id: SectionId) {
  return opened.has(id);
}

export function prefetchSection(id: SectionId) {
  openSection(id);
  const existing = inflight.get(id);
  if (existing !== undefined) {
    return existing;
  }
  const pending = sectionLoaders[id]();
  pending.catch(() => {
    inflight.delete(id);
    opened.delete(id);
  });
  inflight.set(id, pending);
  return pending;
}

export function prefetchAllSections() {
  for (const id of Object.keys(sectionLoaders) as SectionId[]) {
    void prefetchSection(id);
  }
}

export function sectionIdFromHref(href: string) {
  const hashIndex = href.indexOf("#");
  if (hashIndex === -1) {
    return undefined;
  }
  return HASH_TO_SECTION[href.slice(hashIndex + 1)];
}

export function isSectionId(id: string): id is SectionId {
  return id in sectionLoaders;
}

export function isLandingHref(href: string) {
  if (href.includes("#")) {
    return false;
  }
  if (href === "/" || href === "") {
    return true;
  }
  try {
    const url = new URL(href, "https://pr-agent.local");
    return url.pathname === "/" && url.hash === "" && url.search === "";
  } catch {
    return false;
  }
}
