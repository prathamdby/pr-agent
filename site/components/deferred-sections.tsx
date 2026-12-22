import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { attachProgressiveEnhancements } from "@/lib/progressive-enhancements";
import { cleanupScrollAreasIn } from "@/lib/scroll-bar-manager";
import {
  isLandingHref,
  isSectionId,
  isSectionOpen,
  onSectionPrefetch,
  prefetchAllSections,
  prefetchSection,
  sectionIdFromHref,
  sectionLoaders,
  type SectionId,
} from "@/lib/section-chunks";

const markup = import.meta.env.SSR ? (await import("react-dom/server")).renderToStaticMarkup : null;

const loaded = import.meta.env.SSR
  ? await Promise.all([
      sectionLoaders.providers(),
      sectionLoaders.features(),
      sectionLoaders.examples(),
      sectionLoaders.capabilities(),
      sectionLoaders.pricing(),
      sectionLoaders.alternatives(),
      sectionLoaders.faq(),
      sectionLoaders.usage(),
      sectionLoaders.cta(),
    ])
  : null;

type SectionComponent = ComponentType<{ continuesSky?: boolean }>;

type NativeControlSnapshot = {
  readonly checkedRadioValue: string | null;
  readonly openDetails: readonly boolean[];
};

function snapshotNativeControls(root: Element): NativeControlSnapshot {
  const checkedRadio = root.querySelector<HTMLInputElement>("input[type='radio']:checked");
  const openDetails = [...root.querySelectorAll("details")].map((detail) => detail.open);
  return {
    checkedRadioValue: checkedRadio?.value ?? null,
    openDetails,
  };
}

function restoreNativeControls(root: Element, snapshot: NativeControlSnapshot) {
  if (snapshot.checkedRadioValue !== null) {
    const target = [...root.querySelectorAll<HTMLInputElement>("input[type='radio']")].find(
      (radio) => radio.value === snapshot.checkedRadioValue,
    );
    if (target !== undefined) {
      target.checked = true;
    }
  }
  const details = [...root.querySelectorAll("details")];
  snapshot.openDetails.forEach((isOpen, index) => {
    const detail = details[index];
    if (detail !== undefined) {
      detail.open = isOpen;
    }
  });
}

function ClientIsland({
  id,
  sectionId,
  continuesSky = false,
}: {
  readonly id: string;
  readonly sectionId: SectionId;
  readonly continuesSky?: boolean;
}) {
  const [html] = useState(() => document.getElementById(id)?.innerHTML ?? "");
  const [Comp, setComp] = useState<SectionComponent | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const snapshotRef = useRef<NativeControlSnapshot | null>(null);

  useLayoutEffect(() => {
    const root = rootRef.current;
    const snapshot = snapshotRef.current;
    if (Comp === null || root === null || snapshot === null) {
      return;
    }
    snapshotRef.current = null;
    restoreNativeControls(root, snapshot);
  }, [Comp]);

  useEffect(() => {
    if (Comp !== null) {
      return undefined;
    }
    // Prerendered islands in production already carry native controls and document-delegated
    // enhancements; keep their live DOM intact instead of remounting over user state.
    if (html !== "" && !import.meta.env.DEV) {
      return undefined;
    }
    let alive = true;
    const mount = (force = false) => {
      void prefetchSection(sectionId, force ? { force: true } : undefined)
        .then((mod) => {
          if (!alive) {
            return;
          }
          const next = componentFrom(sectionId, mod);
          if (next === null) {
            return;
          }
          const root = rootRef.current;
          if (root !== null) {
            snapshotRef.current = snapshotNativeControls(root);
            cleanupScrollAreasIn(root);
          }
          setComp(() => next);
        })
        .catch(() => {});
    };
    if (html === "" || isSectionOpen(sectionId)) {
      mount(html === "");
    }
    const unsubscribe = onSectionPrefetch((opened) => {
      if (opened === sectionId) {
        mount(false);
      }
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [sectionId, Comp, html]);

  if (Comp !== null) {
    return (
      <div id={id} ref={rootRef} style={{ display: "contents" }}>
        <Comp continuesSky={continuesSky} />
      </div>
    );
  }
  return (
    <div
      id={id}
      ref={rootRef}
      style={{ display: "contents" }}
      suppressHydrationWarning
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

const SECTION_EXPORT: Record<SectionId, string> = {
  providers: "Providers",
  features: "Features",
  examples: "UseCases",
  capabilities: "Capabilities",
  pricing: "Pricing",
  alternatives: "Alternatives",
  faq: "Faq",
  usage: "Quickstart",
  cta: "CtaBanner",
};

function isSectionComponent(value: unknown): value is SectionComponent {
  return typeof value === "function";
}

function componentFrom(id: SectionId, mod: unknown): SectionComponent | null {
  if (typeof mod !== "object" || mod === null) {
    return null;
  }
  const candidate: unknown = Reflect.get(mod, SECTION_EXPORT[id]);
  return isSectionComponent(candidate) ? candidate : null;
}

function Island({
  id,
  sectionId,
  children,
  continuesSky = false,
}: {
  readonly id: string;
  readonly sectionId: SectionId;
  readonly children: ReactNode;
  readonly continuesSky?: boolean;
}) {
  if (import.meta.env.SSR && markup !== null) {
    return (
      <div
        id={id}
        style={{ display: "contents" }}
        dangerouslySetInnerHTML={{ __html: markup(children) }}
      />
    );
  }
  return <ClientIsland id={id} sectionId={sectionId} continuesSky={continuesSky} />;
}

const OBSERVE: ReadonlyArray<readonly [string, SectionId]> = [
  ["#features", "features"],
  ["#examples", "examples"],
  ["#capabilities", "capabilities"],
  ["#pricing", "pricing"],
  ["#alternatives", "alternatives"],
  ["#faq", "faq"],
  ["#usage", "usage"],
  ["#cta-heading", "cta"],
];

function prefetchNearViewport() {
  let observer: IntersectionObserver | undefined;
  const watchViewport = () => {
    const hashed = sectionIdFromHref(window.location.hash);
    if (hashed !== undefined) {
      void prefetchSection(hashed).catch(() => {});
    }
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) {
            continue;
          }
          const id = entry.target.getAttribute("data-section-chunk");
          if (id !== null && isSectionId(id)) {
            observer?.unobserve(entry.target);
            void prefetchSection(id).catch(() => {});
          }
        }
      },
      { rootMargin: "400px 0px" },
    );
    for (const [selector, id] of OBSERVE) {
      const node = document.querySelector(selector);
      if (node !== null) {
        node.setAttribute("data-section-chunk", id);
        observer.observe(node);
      }
    }
  };
  if (document.readyState === "complete") {
    watchViewport();
  } else {
    window.addEventListener("load", watchViewport, { once: true });
  }
  return () => {
    window.removeEventListener("load", watchViewport);
    observer?.disconnect();
  };
}

export function SectionPrefetch() {
  useEffect(() => {
    const cleanupEnhancements = attachProgressiveEnhancements(document);
    const onIntent = (event: Event) => {
      // Production "/" keeps its prerendered markup and never mounts an island, so a chunk is
      // only worth fetching on another route that can navigate there.
      if (!import.meta.env.DEV && window.location.pathname === "/") {
        return;
      }
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      const link = target.closest("a[href]");
      if (link === null) {
        return;
      }
      const href = link.getAttribute("href");
      if (href === null) {
        return;
      }
      const id = sectionIdFromHref(href);
      if (id !== undefined) {
        void prefetchSection(id).catch(() => {});
        return;
      }
      if (isLandingHref(href) && window.location.pathname !== "/") {
        prefetchAllSections();
      }
    };
    document.addEventListener("mouseover", onIntent);
    document.addEventListener("focusin", onIntent);
    document.addEventListener("touchstart", onIntent, { passive: true });

    const stopViewportPrefetch = import.meta.env.DEV ? prefetchNearViewport() : undefined;

    return () => {
      cleanupEnhancements();
      document.removeEventListener("mouseover", onIntent);
      document.removeEventListener("focusin", onIntent);
      document.removeEventListener("touchstart", onIntent);
      stopViewportPrefetch?.();
    };
  }, []);
  return null;
}

export function DeferredProviders() {
  const Providers = loaded?.[0].Providers;
  return (
    <Island id="island-providers" sectionId="providers">
      {Providers ? <Providers /> : null}
    </Island>
  );
}

export function DeferredFeatures() {
  const Features = loaded?.[1].Features;
  return (
    <Island id="island-features" sectionId="features">
      {Features ? <Features /> : null}
    </Island>
  );
}

export function DeferredExamples() {
  const UseCases = loaded?.[2].UseCases;
  return (
    <Island id="island-examples" sectionId="examples">
      {UseCases ? <UseCases /> : null}
    </Island>
  );
}

export function DeferredCapabilities() {
  const Capabilities = loaded?.[3].Capabilities;
  return (
    <Island id="island-capabilities" sectionId="capabilities">
      {Capabilities ? <Capabilities /> : null}
    </Island>
  );
}

export function DeferredPricing() {
  const Pricing = loaded?.[4].Pricing;
  return (
    <Island id="island-pricing" sectionId="pricing">
      {Pricing ? <Pricing /> : null}
    </Island>
  );
}

export function DeferredAlternatives() {
  const Alternatives = loaded?.[5].Alternatives;
  return (
    <Island id="island-alternatives" sectionId="alternatives">
      {Alternatives ? <Alternatives /> : null}
    </Island>
  );
}

export function DeferredFaq() {
  const Faq = loaded?.[6].Faq;
  return (
    <Island id="island-faq" sectionId="faq">
      {Faq ? <Faq /> : null}
    </Island>
  );
}

export function DeferredUsage() {
  const Quickstart = loaded?.[7].Quickstart;
  return (
    <Island id="island-usage" sectionId="usage">
      {Quickstart ? <Quickstart /> : null}
    </Island>
  );
}

export function DeferredCta() {
  const CtaBanner = loaded?.[8].CtaBanner;
  return (
    <Island id="island-cta" sectionId="cta">
      {CtaBanner ? <CtaBanner /> : null}
    </Island>
  );
}
