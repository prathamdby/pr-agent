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
} as const;

export type SectionId = keyof typeof sectionLoaders;
export type SectionChunkStatus = "idle" | "loading" | "ready" | "failed";

type LoaderMap = Record<SectionId, () => Promise<unknown>>;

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

export function createSectionChunkController(loaders: LoaderMap) {
  const status = new Map<SectionId, SectionChunkStatus>();
  const inflight = new Map<SectionId, Promise<unknown>>();
  const modules = new Map<SectionId, unknown>();
  const listeners = new Set<(id: SectionId) => void>();

  const notify = (id: SectionId) => {
    listeners.forEach((listener) => {
      listener(id);
    });
  };

  const getSectionStatus = (id: SectionId): SectionChunkStatus => status.get(id) ?? "idle";

  const isSectionOpen = (id: SectionId): boolean => {
    const current = getSectionStatus(id);
    return current === "loading" || current === "ready";
  };

  const onSectionPrefetch = (listener: (id: SectionId) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const prefetchSection = (
    id: SectionId,
    options?: { readonly force?: boolean },
  ): Promise<unknown> => {
    const current = getSectionStatus(id);
    if (current === "ready") {
      return Promise.resolve(modules.get(id));
    }
    if (current === "failed" && options?.force !== true) {
      return Promise.reject(new Error(`Section chunk "${id}" already failed to load`));
    }
    const existing = inflight.get(id);
    if (existing !== undefined) {
      return existing;
    }

    status.set(id, "loading");
    const pending = loaders[id]()
      .then((mod) => {
        modules.set(id, mod);
        status.set(id, "ready");
        inflight.delete(id);
        return mod;
      })
      .catch((error: unknown) => {
        status.set(id, "failed");
        inflight.delete(id);
        throw error;
      });
    inflight.set(id, pending);
    notify(id);
    return pending;
  };

  const prefetchAllSections = () => {
    for (const id of Object.keys(loaders)) {
      if (isSectionId(id)) {
        void prefetchSection(id).catch(() => {});
      }
    }
  };

  return {
    getSectionStatus,
    isSectionOpen,
    onSectionPrefetch,
    prefetchSection,
    prefetchAllSections,
  };
}

const defaultController = createSectionChunkController(sectionLoaders);

export const getSectionStatus = defaultController.getSectionStatus;
export const isSectionOpen = defaultController.isSectionOpen;
export const onSectionPrefetch = defaultController.onSectionPrefetch;
export const prefetchSection = defaultController.prefetchSection;
export const prefetchAllSections = defaultController.prefetchAllSections;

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
