import { afterEach, describe, expect, it, vi } from "vitest";
import * as evlog from "../src/evlog.ts";
import type {
  SpecialistId,
  SpecialistOutcome,
} from "../src/review/orchestrator/orchestratorTypes.ts";
import { pumpSpecialistCompletions } from "../src/review/orchestrator/completionPump.ts";
import { createAsyncMutex } from "../src/util/asyncMutex.ts";

type Deferred<T> = {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return ((pinnedReturn: Deferred<T>) => pinnedReturn)({ promise, resolve });
}

function emptyOutcome(specialist: SpecialistId) {
  return ((pinnedReturn: SpecialistOutcome) => pinnedReturn)({
    kind: "empty",
    specialist,
    durationMs: 1,
  });
}

describe("pumpSpecialistCompletions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns immediately when no specialists are pending", async () => {
    const onOutcome = vi.fn(async () => undefined);
    const shouldContinue = vi.fn(() => true);

    await expect(
      pumpSpecialistCompletions({
        pending: new Map(),
        onOutcome,
        shouldContinue,
      }),
    ).resolves.toEqual([]);
    expect(shouldContinue).not.toHaveBeenCalled();
    expect(onOutcome).not.toHaveBeenCalled();
  });

  it("delivers outcomes in completion order instead of dispatch order", async () => {
    const correctness = deferred<SpecialistOutcome>();
    const security = deferred<SpecialistOutcome>();
    const quality = deferred<SpecialistOutcome>();
    const handled: SpecialistId[] = [];
    const pump = pumpSpecialistCompletions({
      pending: new Map([
        ["correctness", correctness.promise],
        ["security", security.promise],
        ["quality", quality.promise],
      ]),
      onOutcome: async (outcome) => {
        handled.push(outcome.specialist);
      },
      shouldContinue: () => true,
    });

    quality.resolve(emptyOutcome("quality"));
    correctness.resolve(emptyOutcome("correctness"));
    security.resolve(emptyOutcome("security"));

    const outcomes = await pump;

    expect(handled).toEqual(["quality", "correctness", "security"]);
    expect(outcomes.map((outcome) => outcome.specialist)).toEqual([
      "quality",
      "correctness",
      "security",
    ]);
  });

  it("preserves settlement order while awaiting each handler serially", async () => {
    const correctness = deferred<SpecialistOutcome>();
    const security = deferred<SpecialistOutcome>();
    const quality = deferred<SpecialistOutcome>();
    const correctnessHandlingStarted = deferred<void>();
    const finishCorrectnessHandling = deferred<void>();
    const events: string[] = [];
    const pump = pumpSpecialistCompletions({
      pending: new Map([
        ["correctness", correctness.promise],
        ["security", security.promise],
        ["quality", quality.promise],
      ]),
      onOutcome: async (outcome) => {
        events.push(`start:${outcome.specialist}`);
        if (outcome.specialist === "correctness") {
          correctnessHandlingStarted.resolve(undefined);
          await finishCorrectnessHandling.promise;
        }
        events.push(`end:${outcome.specialist}`);
      },
      shouldContinue: () => true,
    });

    correctness.resolve(emptyOutcome("correctness"));
    await correctnessHandlingStarted.promise;
    quality.resolve(emptyOutcome("quality"));
    security.resolve(emptyOutcome("security"));
    finishCorrectnessHandling.resolve(undefined);

    const outcomes = await pump;

    expect(events).toEqual([
      "start:correctness",
      "end:correctness",
      "start:quality",
      "end:quality",
      "start:security",
      "end:security",
    ]);
    expect(outcomes.map((outcome) => outcome.specialist)).toEqual([
      "correctness",
      "quality",
      "security",
    ]);
  });

  it("stops handling after the run gate closes but still joins every specialist", async () => {
    const correctness = deferred<SpecialistOutcome>();
    const security = deferred<SpecialistOutcome>();
    const quality = deferred<SpecialistOutcome>();
    const handled: SpecialistId[] = [];
    let gateChecks = 0;
    const pump = pumpSpecialistCompletions({
      pending: new Map([
        ["correctness", correctness.promise],
        ["security", security.promise],
        ["quality", quality.promise],
      ]),
      onOutcome: async (outcome) => {
        handled.push(outcome.specialist);
      },
      shouldContinue: () => {
        gateChecks += 1;
        return gateChecks !== 2;
      },
    });

    correctness.resolve(emptyOutcome("correctness"));
    quality.resolve(emptyOutcome("quality"));
    security.resolve(emptyOutcome("security"));

    const outcomes = await pump;

    expect(handled).toEqual(["correctness"]);
    expect(outcomes.map((outcome) => outcome.specialist)).toEqual([
      "correctness",
      "quality",
      "security",
    ]);
  });

  it("does not start another handler when the run gate closes during active handling", async () => {
    const correctness = deferred<SpecialistOutcome>();
    const security = deferred<SpecialistOutcome>();
    const quality = deferred<SpecialistOutcome>();
    const correctnessHandlingStarted = deferred<void>();
    const finishCorrectnessHandling = deferred<void>();
    const handled: SpecialistId[] = [];
    let shouldContinue = true;
    const pump = pumpSpecialistCompletions({
      pending: new Map([
        ["correctness", correctness.promise],
        ["security", security.promise],
        ["quality", quality.promise],
      ]),
      onOutcome: async (outcome) => {
        handled.push(outcome.specialist);
        if (outcome.specialist === "correctness") {
          correctnessHandlingStarted.resolve(undefined);
          await finishCorrectnessHandling.promise;
        }
      },
      shouldContinue: () => shouldContinue,
    });

    correctness.resolve(emptyOutcome("correctness"));
    await correctnessHandlingStarted.promise;
    quality.resolve(emptyOutcome("quality"));
    security.resolve(emptyOutcome("security"));
    shouldContinue = false;
    finishCorrectnessHandling.resolve(undefined);

    const outcomes = await pump;

    expect(handled).toEqual(["correctness"]);
    expect(outcomes.map((outcome) => outcome.specialist)).toEqual([
      "correctness",
      "quality",
      "security",
    ]);
  });

  it("turns a rejected specialist promise into an error outcome without hanging", async () => {
    const logWarn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    const correctness = deferred<SpecialistOutcome>();
    const security = Promise.reject(new Error("specialist crashed"));
    const handled: SpecialistId[] = [];
    const pump = pumpSpecialistCompletions({
      pending: new Map([
        ["correctness", correctness.promise],
        ["security", security],
      ]),
      onOutcome: async (outcome) => {
        handled.push(outcome.specialist);
      },
      shouldContinue: () => true,
    });

    correctness.resolve(emptyOutcome("correctness"));

    const outcomes = await pump;

    expect(handled).toEqual(["correctness", "security"]);
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toContainEqual(emptyOutcome("correctness"));
    const rejected = outcomes.find((outcome) => outcome.specialist === "security");
    expect(rejected).toMatchObject({
      kind: "error",
      specialist: "security",
      durationMs: 0,
      error: expect.objectContaining({
        code: "review.specialist_promise_rejected",
        message: "specialist crashed",
      }),
    });
    expect(logWarn).toHaveBeenCalledWith(
      "review_specialist_promise_rejected",
      expect.objectContaining({
        specialist: "security",
        errorCode: "review.specialist_promise_rejected",
        errorMessage: "specialist crashed",
      }),
    );
  });

  it("logs a handler failure and continues with later specialist outcomes", async () => {
    const logWarn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    const correctness = deferred<SpecialistOutcome>();
    const security = deferred<SpecialistOutcome>();
    const handled: SpecialistId[] = [];
    const pump = pumpSpecialistCompletions({
      pending: new Map([
        ["correctness", correctness.promise],
        ["security", security.promise],
      ]),
      onOutcome: async (outcome) => {
        handled.push(outcome.specialist);
        if (outcome.specialist === "correctness") throw new Error("send failed");
      },
      shouldContinue: () => true,
    });

    correctness.resolve(emptyOutcome("correctness"));
    security.resolve(emptyOutcome("security"));

    await expect(pump).resolves.toEqual([emptyOutcome("correctness"), emptyOutcome("security")]);
    expect(handled).toEqual(["correctness", "security"]);
    expect(logWarn).toHaveBeenCalledWith(
      "review_specialist_outcome_handler_failed",
      expect.objectContaining({
        specialist: "correctness",
        outcomeKind: "empty",
        errorCode: "review.orchestrator_outcome_handler_failed",
        errorMessage: "send failed",
      }),
    );
  });

  it("overlaps two handlers when maxInFlight is 2 and joins them before returning", async () => {
    const correctness = deferred<SpecialistOutcome>();
    const security = deferred<SpecialistOutcome>();
    const quality = deferred<SpecialistOutcome>();
    const releaseFirstTwo = deferred<void>();
    const qualityStarted = deferred<void>();
    const releaseQuality = deferred<void>();
    const handled: SpecialistId[] = [];
    let started = 0;
    const bothStarted = deferred<void>();
    let returned = false;
    const pump = pumpSpecialistCompletions({
      pending: new Map([
        ["correctness", correctness.promise],
        ["security", security.promise],
        ["quality", quality.promise],
      ]),
      maxInFlight: 2,
      onOutcome: async (outcome) => {
        handled.push(outcome.specialist);
        if (outcome.specialist === "quality") {
          qualityStarted.resolve(undefined);
          await releaseQuality.promise;
          return;
        }
        started += 1;
        if (started === 2) bothStarted.resolve(undefined);
        await releaseFirstTwo.promise;
      },
      shouldContinue: () => true,
    }).then((outcomes) => {
      returned = true;
      return outcomes;
    });

    correctness.resolve(emptyOutcome("correctness"));
    security.resolve(emptyOutcome("security"));
    quality.resolve(emptyOutcome("quality"));
    await bothStarted.promise;
    expect(handled).toEqual(["correctness", "security"]);
    expect(returned).toBe(false);

    releaseFirstTwo.resolve(undefined);
    await qualityStarted.promise;
    expect(returned).toBe(false);
    expect(handled).toEqual(["correctness", "security", "quality"]);

    releaseQuality.resolve(undefined);
    const outcomes = await pump;
    expect(returned).toBe(true);
    expect(outcomes.map((outcome) => outcome.specialist)).toEqual([
      "correctness",
      "security",
      "quality",
    ]);
  });

  it("starts no new handler when shouldContinue turns false while handlers are in flight", async () => {
    const correctness = deferred<SpecialistOutcome>();
    const security = deferred<SpecialistOutcome>();
    const quality = deferred<SpecialistOutcome>();
    const hold = deferred<void>();
    const bothStarted = deferred<void>();
    const handled: SpecialistId[] = [];
    let started = 0;
    let allow = true;
    let returned = false;
    const pump = pumpSpecialistCompletions({
      pending: new Map([
        ["correctness", correctness.promise],
        ["security", security.promise],
        ["quality", quality.promise],
      ]),
      maxInFlight: 2,
      onOutcome: async (outcome) => {
        handled.push(outcome.specialist);
        started += 1;
        if (started === 2) {
          allow = false;
          bothStarted.resolve(undefined);
        }
        await hold.promise;
      },
      shouldContinue: () => allow,
    }).then((outcomes) => {
      returned = true;
      return outcomes;
    });

    correctness.resolve(emptyOutcome("correctness"));
    security.resolve(emptyOutcome("security"));
    quality.resolve(emptyOutcome("quality"));
    await bothStarted.promise;
    expect(handled).toEqual(["correctness", "security"]);
    expect(returned).toBe(false);

    hold.resolve(undefined);
    const outcomes = await pump;
    expect(returned).toBe(true);
    expect(handled).toEqual(["correctness", "security"]);
    expect(outcomes.map((outcome) => outcome.specialist)).toEqual([
      "correctness",
      "security",
      "quality",
    ]);
  });
});

describe("createAsyncMutex", () => {
  it("runs waiters in call order and releases the lock after rejection", async () => {
    const mutex = createAsyncMutex();
    const order: string[] = [];
    const started = deferred<void>();
    const release = deferred<void>();
    const first = mutex.run(async () => {
      order.push("first");
      started.resolve(undefined);
      await release.promise;
      throw new Error("boom");
    });
    const second = mutex.run(async () => {
      order.push("second");
      return "next";
    });

    await started.promise;
    expect(order).toEqual(["first"]);
    release.resolve(undefined);
    await expect(first).rejects.toThrow("boom");
    await expect(second).resolves.toBe("next");
    expect(order).toEqual(["first", "second"]);
  });
});
