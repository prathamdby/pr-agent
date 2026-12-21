import { describe, expect, it } from "bun:test";
import {
  createSectionChunkController,
  isLandingHref,
  isSectionId,
  sectionIdFromHref,
  type SectionId,
} from "../lib/section-chunks.ts";

function makeLoaders(overrides: Partial<Record<SectionId, () => Promise<unknown>>> = {}) {
  const counts: Record<SectionId, number> = {
    providers: 0,
    features: 0,
    examples: 0,
    capabilities: 0,
    pricing: 0,
    alternatives: 0,
    faq: 0,
    usage: 0,
    cta: 0,
  };
  const make = (id: SectionId) => () => {
    counts[id] += 1;
    const custom = overrides[id];
    return custom ? custom() : Promise.resolve({ id });
  };
  return {
    counts,
    loaders: {
      providers: make("providers"),
      features: make("features"),
      examples: make("examples"),
      capabilities: make("capabilities"),
      pricing: make("pricing"),
      alternatives: make("alternatives"),
      faq: make("faq"),
      usage: make("usage"),
      cta: make("cta"),
    },
  };
}

async function expectRejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
    return new Error(String(error));
  }
  throw new Error("Expected promise to reject");
}

describe("section chunk controller", () => {
  it("deduplicates single-flight loads and caches ready modules", async () => {
    let resolveExamples: ((value: unknown) => void) | undefined;
    const { counts, loaders } = makeLoaders({
      examples: () =>
        new Promise((resolve) => {
          resolveExamples = resolve;
        }),
    });
    const controller = createSectionChunkController(loaders);
    const events: SectionId[] = [];
    const unsubscribe = controller.onSectionPrefetch((id) => events.push(id));

    expect(controller.getSectionStatus("examples")).toBe("idle");
    expect(controller.isSectionOpen("examples")).toBe(false);

    const first = controller.prefetchSection("examples");
    const second = controller.prefetchSection("examples");
    expect(first).toBe(second);
    expect(controller.getSectionStatus("examples")).toBe("loading");
    expect(controller.isSectionOpen("examples")).toBe(true);
    expect(counts.examples).toBe(1);
    expect(events).toEqual(["examples"]);

    const mod = { UseCases: () => null };
    resolveExamples?.(mod);
    expect(await first).toBe(mod);
    expect(controller.getSectionStatus("examples")).toBe("ready");

    expect(await controller.prefetchSection("examples")).toBe(mod);
    expect(counts.examples).toBe(1);

    unsubscribe();
    await controller.prefetchSection("faq");
    expect(events).toEqual(["examples"]);
  });

  it("caps automatic retries once a section chunk fails", async () => {
    const { counts, loaders } = makeLoaders({
      examples: () => Promise.reject(new Error("chunk failed")),
    });
    const controller = createSectionChunkController(loaders);

    const firstError = await expectRejection(controller.prefetchSection("examples"));
    expect(firstError.message).toContain("chunk failed");
    expect(controller.getSectionStatus("examples")).toBe("failed");
    expect(controller.isSectionOpen("examples")).toBe(false);
    expect(counts.examples).toBe(1);

    const secondError = await expectRejection(controller.prefetchSection("examples"));
    expect(secondError.message).toContain("already failed");
    expect(counts.examples).toBe(1);
  });

  it("allows forced retry after a failed speculative prefetch and caches the loaded module", async () => {
    let shouldFail = true;
    const recoveredMod = { UseCases: () => null };
    const { counts, loaders } = makeLoaders({
      examples: () =>
        shouldFail ? Promise.reject(new Error("transient offline")) : Promise.resolve(recoveredMod),
    });
    const controller = createSectionChunkController(loaders);

    await expectRejection(controller.prefetchSection("examples"));
    expect(controller.getSectionStatus("examples")).toBe("failed");
    expect(counts.examples).toBe(1);

    await expectRejection(controller.prefetchSection("examples"));
    expect(counts.examples).toBe(1);

    shouldFail = false;
    const loaded = await controller.prefetchSection("examples", { force: true });
    expect(loaded).toBe(recoveredMod);
    expect(controller.getSectionStatus("examples")).toBe("ready");
    expect(counts.examples).toBe(2);

    expect(await controller.prefetchSection("examples")).toBe(recoveredMod);
    expect(counts.examples).toBe(2);
  });

  it("prefetches all sections without unhandled rejections when one fails", async () => {
    const { counts, loaders } = makeLoaders({
      faq: () => Promise.reject(new Error("offline")),
    });
    const controller = createSectionChunkController(loaders);
    controller.prefetchAllSections();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(counts.examples).toBe(1);
    expect(counts.faq).toBe(1);
    expect(controller.getSectionStatus("examples")).toBe("ready");
    expect(controller.getSectionStatus("faq")).toBe("failed");
  });

  it("parses section hashes and landing links accurately", () => {
    expect(sectionIdFromHref("#examples")).toBe("examples");
    expect(sectionIdFromHref("/#faq")).toBe("faq");
    expect(sectionIdFromHref("/#unknown")).toBeUndefined();
    expect(sectionIdFromHref("/docs")).toBeUndefined();
    expect(isSectionId("usage")).toBe(true);
    expect(isSectionId("missing")).toBe(false);
    expect(isLandingHref("/")).toBe(true);
    expect(isLandingHref("https://pr-agent.local/")).toBe(true);
    expect(isLandingHref("/#pricing")).toBe(false);
    expect(isLandingHref("/missing")).toBe(false);
  });
});
