import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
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

const CONTROL = "button, summary, [role='tab'], input, select, textarea";

type PendingAction = {
  readonly path: readonly number[];
};

function pathWithin(root: Element, target: Element) {
  const path: number[] = [];
  let node: Element | null = target;
  while (node !== null && node !== root) {
    const parent: Element | null = node.parentElement;
    if (parent === null) {
      return null;
    }
    path.unshift(Array.prototype.indexOf.call(parent.children, node));
    node = parent;
  }
  return node === root ? path : null;
}

function elementAt(root: Element, path: readonly number[]) {
  let node: Element = root;
  for (const index of path) {
    const next = node.children.item(index);
    if (next === null) {
      return null;
    }
    node = next;
  }
  return node;
}

function controlFrom(target: Element) {
  if (target.closest("a[href]") !== null) {
    return null;
  }
  return target.closest(CONTROL);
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
  const pending = useRef<PendingAction | null>(null);
  const replaying = useRef(false);
  const giveUp = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const action = pending.current;
    const root = rootRef.current;
    if (Comp === null || action === null || root === null) {
      return;
    }
    pending.current = null;
    const node = elementAt(root, action.path);
    if (!(node instanceof HTMLElement)) {
      return;
    }
    node.focus();
    replaying.current = true;
    node.click();
    replaying.current = false;
  }, [Comp]);

  useEffect(() => {
    let alive = true;
    const mount = () => {
      void sectionLoaders[sectionId]()
        .then((mod) => {
          if (!alive) {
            return;
          }
          const next = componentFrom(sectionId, mod);
          if (next !== null) {
            setComp(() => next);
          }
        })
        .catch(() => {
          giveUp.current = true;
          pending.current = null;
        });
    };
    if (isSectionOpen(sectionId)) {
      mount();
    }
    const unsubscribe = onSectionPrefetch((opened) => {
      if (opened === sectionId) {
        mount();
      }
    });
    const root = rootRef.current;
    if (root !== null) {
      const hold = (event: Event) => {
        if (giveUp.current || replaying.current || (alive && Comp !== null)) {
          return;
        }
        if (event instanceof KeyboardEvent && event.key !== "Enter" && event.key !== " ") {
          return;
        }
        const target = event.target;
        if (!(target instanceof Element) || !root.contains(target)) {
          return;
        }
        const control = controlFrom(target);
        if (control === null) {
          return;
        }
        const path = pathWithin(root, control);
        if (path === null) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        pending.current = { path };
        void prefetchSection(sectionId);
      };
      root.addEventListener("click", hold, true);
      root.addEventListener("keydown", hold, true);
      const warmup = () => {
        void prefetchSection(sectionId);
      };
      root.addEventListener("pointerdown", warmup, true);
      root.addEventListener("focusin", warmup);
      return () => {
        alive = false;
        unsubscribe();
        root.removeEventListener("click", hold, true);
        root.removeEventListener("keydown", hold, true);
        root.removeEventListener("pointerdown", warmup, true);
        root.removeEventListener("focusin", warmup);
      };
    }
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [sectionId, Comp]);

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

function componentFrom(
  id: SectionId,
  mod: Awaited<ReturnType<(typeof sectionLoaders)[SectionId]>>,
): SectionComponent | null {
  if (id === "providers" && "Providers" in mod) return mod.Providers;
  if (id === "features" && "Features" in mod) return mod.Features;
  if (id === "examples" && "UseCases" in mod) return mod.UseCases;
  if (id === "capabilities" && "Capabilities" in mod) return mod.Capabilities;
  if (id === "pricing" && "Pricing" in mod) return mod.Pricing;
  if (id === "alternatives" && "Alternatives" in mod) return mod.Alternatives;
  if (id === "faq" && "Faq" in mod) return mod.Faq;
  if (id === "usage" && "Quickstart" in mod) return mod.Quickstart;
  if (id === "cta" && "CtaBanner" in mod) return mod.CtaBanner;
  return null;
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

export function SectionPrefetch() {
  useEffect(() => {
    const onIntent = (event: Event) => {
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
        void prefetchSection(id);
        return;
      }
      if (isLandingHref(href) && window.location.pathname !== "/") {
        prefetchAllSections();
      }
    };
    document.addEventListener("mouseover", onIntent);
    document.addEventListener("focusin", onIntent);
    document.addEventListener("touchstart", onIntent, { passive: true });

    let observer: IntersectionObserver | undefined;
    const targets: Array<{ readonly node: Element; readonly id: SectionId }> = [];
    const onScroll = () => {
      for (const target of targets) {
        const rect = target.node.getBoundingClientRect();
        if (rect.bottom > -1200 && rect.top < window.innerHeight + 1200) {
          void prefetchSection(target.id).catch(() => undefined);
        }
      }
    };
    const watchViewport = () => {
      const hashed = sectionIdFromHref(window.location.hash);
      if (hashed !== undefined) {
        void prefetchSection(hashed);
      }
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) {
              continue;
            }
            const id = entry.target.getAttribute("data-section-chunk");
            if (id !== null && isSectionId(id)) {
              void prefetchSection(id).then(
                () => {
                  observer?.unobserve(entry.target);
                },
                () => {
                  if (entry.target.getAttribute("data-section-retried") === "true") {
                    return;
                  }
                  entry.target.setAttribute("data-section-retried", "true");
                  observer?.unobserve(entry.target);
                  observer?.observe(entry.target);
                },
              );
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
          targets.push({ node, id });
        }
      }
      window.addEventListener("scroll", onScroll, { passive: true });
    };
    if (document.readyState === "complete") {
      watchViewport();
    } else {
      window.addEventListener("load", watchViewport, { once: true });
    }

    return () => {
      document.removeEventListener("mouseover", onIntent);
      document.removeEventListener("focusin", onIntent);
      document.removeEventListener("touchstart", onIntent);
      window.removeEventListener("load", watchViewport);
      window.removeEventListener("scroll", onScroll);
      observer?.disconnect();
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
