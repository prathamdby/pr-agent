import assert from "node:assert/strict";
import path from "node:path";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConforms, createSpockTrace } from "tear-spock";
import {
  withPrRepositoryView,
  type LocalPrWorkspace,
  type PreparePrRepositoryViewParams,
} from "../../src/prWorkspace/localPrWorkspace.ts";
import { PR_REPOSITORY_VIEW_RELEASE_GRACE_MS } from "../../src/settings/index.ts";
import type { FuzzTarget } from "../types.ts";

const SPEC_PATH = path.resolve(import.meta.dirname, "../../spec/pr_repository_view_cache.spock");

type CallerId = "C1" | "C2" | "C3";
type CallerPhase = "Idle" | "AwaitingPrepare" | "UsingView";
type CacheStatus = "Absent" | "Preparing" | "Ready" | "GraceTimer";

type Deferred<T> = {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

type CacheOp =
  | { readonly kind: "enter"; readonly caller: CallerId }
  | { readonly kind: "prepare_ok" }
  | { readonly kind: "prepare_fail" }
  | { readonly kind: "finish"; readonly caller: CallerId; readonly failFn: boolean }
  | { readonly kind: "fire_grace_timer" };

const opGen = gen.oneOf(
  gen.record({ kind: gen.constant("enter"), caller: gen.constantFrom("C1", "C2", "C3") }),
  gen.record({ kind: gen.constant("prepare_ok") }),
  gen.record({ kind: gen.constant("prepare_fail") }),
  gen.record({
    kind: gen.constant("finish"),
    caller: gen.constantFrom("C1", "C2", "C3"),
    failFn: gen.bool(),
  }),
  gen.record({ kind: gen.constant("fire_grace_timer") }),
);

let trialCounter = 0;

export const viewCacheTarget: FuzzTarget = {
  name: "view-cache",
  spec: "spec/pr_repository_view_cache.spock",
  description:
    "Fuzzes concurrent withPrRepositoryView refcounting, shared prepare, and grace cleanup against pr_repository_view_cache.spock",
  async run(options: PropertyOptions) {
    await property(gen.array(opGen, { minLength: 1, maxLength: 16 }), async (ops: CacheOp[]) => {
      trialCounter += 1;
      const headSha = `fuzz-sha-${trialCounter}`;
      const callerPhase: Record<CallerId, CallerPhase> = {
        C1: "Idle",
        C2: "Idle",
        C3: "Idle",
      };
      const fnGates: Partial<Record<CallerId, Deferred<void>>> = {};
      const inflightCalls: Partial<Record<CallerId, Promise<void>>> = {};
      const prepareState: {
        pending: Deferred<LocalPrWorkspace> | null;
        started: Deferred<void> | null;
      } = { pending: null, started: null };
      let workspacesCreated = 0;
      let workspacesCleaned = 0;
      let activeWorkspaceCleaned = false;
      let doubleCleanup = false;
      const cleanedIds = new Set<number>();

      const origSetTimeout = globalThis.setTimeout;
      const origClearTimeout = globalThis.clearTimeout;
      const origFetch = globalThis.fetch;
      const timers = new Map<number, () => void>();
      let nextTimerId = 1;

      globalThis.fetch = async () =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });

      globalThis.setTimeout = ((
        fn: (...args: unknown[]) => void,
        delay?: number,
        ...args: unknown[]
      ) => {
        if (
          delay === PR_REPOSITORY_VIEW_RELEASE_GRACE_MS &&
          String(fn).includes("pr_repository_view_cleanup_failed")
        ) {
          const id = nextTimerId;
          nextTimerId += 1;
          timers.set(id, () => fn(...args));
          return {
            fuzzGraceTimerId: id,
            unref() {},
          } as unknown as ReturnType<typeof setTimeout>;
        }
        return origSetTimeout(fn, delay, ...args);
      }) as typeof setTimeout;

      globalThis.clearTimeout = (handle: unknown) => {
        if (handle != null && typeof handle === "object" && "fuzzGraceTimerId" in handle) {
          timers.delete((handle as { fuzzGraceTimerId: number }).fuzzGraceTimerId);
          return;
        }
        origClearTimeout(handle as ReturnType<typeof setTimeout>);
      };

      const countActive = () =>
        (["C1", "C2", "C3"] as const).filter((c) => callerPhase[c] !== "Idle").length;

      const observeCacheStatus = (): CacheStatus => {
        if (prepareState.pending != null) return "Preparing";
        if (timers.size > 0) return "GraceTimer";
        if (countActive() > 0) return "Ready";
        return "Absent";
      };

      const snapshot = () => ({
        caller_phase: [
          ["C1", callerPhase.C1],
          ["C2", callerPhase.C2],
          ["C3", callerPhase.C3],
        ],
        cache_status: observeCacheStatus(),
        refcount: countActive(),
        workspaces_created: workspacesCreated,
        workspaces_cleaned: workspacesCleaned,
        active_workspace_cleaned: activeWorkspaceCleaned,
        double_cleanup: doubleCleanup,
      });

      const trace = createSpockTrace().init(snapshot());

      const makeParams = (): PreparePrRepositoryViewParams => ({
        owner: "fuzz-owner",
        repo: "fuzz-repo",
        prNumber: trialCounter,
        headSha,
        repositorySizeKb: 100,
        includePolicySnapshot: false,
        gitCredentialAuth: async () => ({ token: "fuzz-token", expiresAtTs: Date.now() + 60_000 }),
        pullRequest: {
          title: "fuzz",
          body: null,
          changed_files: 0,
          additions: 0,
          deletions: 0,
          head: { sha: headSha },
          base: { sha: "base-sha" },
        },
        prFiles: {
          files: [],
          truncated: false,
          omittedCountLowerBound: 0,
          totalChanges: 0,
          headSha,
        },
        prepareWorkspace: async () => {
          const deferred = createDeferred<LocalPrWorkspace>();
          prepareState.pending = deferred;
          prepareState.started?.resolve();
          prepareState.started = null;
          return deferred.promise;
        },
      });

      const makeFakeWorkspace = (wsId: number): LocalPrWorkspace =>
        ({
          rootDir: `/tmp/fuzz-${wsId}`,
          privateGitDir: `/tmp/fuzz-${wsId}/.git`,
          agentCwd: `/tmp/fuzz-${wsId}/work`,
          reader: {
            changedFiles: [],
            stats: { truncated: false, totalChanges: 0, fileCount: 0 },
            checkoutMode: "full",
            checkoutPaths: new Set<string>(),
          },
          policySnapshot: null,
          checkoutTelemetry: { mode: "full", fetchAttempts: [] },
          cleanup: async () => {
            if (cleanedIds.has(wsId)) doubleCleanup = true;
            cleanedIds.add(wsId);
            if ((["C1", "C2", "C3"] as const).some((c) => callerPhase[c] === "UsingView")) {
              activeWorkspaceCleaned = true;
            }
            workspacesCleaned += 1;
          },
        }) as unknown as LocalPrWorkspace;

      try {
        for (const op of ops) {
          switch (op.kind) {
            case "enter": {
              if (callerPhase[op.caller] !== "Idle" || workspacesCreated >= 3) continue;
              const statusBefore = observeCacheStatus();
              const gate = createDeferred<void>();
              fnGates[op.caller] = gate;
              callerPhase[op.caller] =
                statusBefore === "Absent" || statusBefore === "Preparing"
                  ? "AwaitingPrepare"
                  : "UsingView";
              const waitForPrepare = statusBefore === "Absent" ? createDeferred<void>() : null;
              if (waitForPrepare != null) prepareState.started = waitForPrepare;
              inflightCalls[op.caller] = withPrRepositoryView(makeParams(), async () => {
                await gate.promise;
              }).catch(() => {});
              if (waitForPrepare != null) await waitForPrepare.promise;
              else await flushMicrotasks(20);
              trace.step(snapshot(), "enter", [op.caller]);
              break;
            }
            case "prepare_ok": {
              const d = prepareState.pending;
              if (d == null) continue;
              prepareState.pending = null;
              workspacesCreated += 1;
              d.resolve(makeFakeWorkspace(workspacesCreated));
              await flushMicrotasks(20);
              for (const c of ["C1", "C2", "C3"] as const) {
                if (callerPhase[c] === "AwaitingPrepare") callerPhase[c] = "UsingView";
              }
              trace.step(snapshot(), "prepare_succeeds", []);
              break;
            }
            case "prepare_fail": {
              const d = prepareState.pending;
              if (d == null) continue;
              prepareState.pending = null;
              d.reject(new Error("transient prepare failure"));
              await flushMicrotasks(20);
              for (const c of ["C1", "C2", "C3"] as const) {
                if (callerPhase[c] === "AwaitingPrepare") {
                  callerPhase[c] = "Idle";
                  delete fnGates[c];
                  delete inflightCalls[c];
                }
              }
              trace.step(snapshot(), "prepare_fails", []);
              break;
            }
            case "finish": {
              if (callerPhase[op.caller] !== "UsingView") continue;
              const gate = fnGates[op.caller];
              const call = inflightCalls[op.caller];
              delete fnGates[op.caller];
              delete inflightCalls[op.caller];
              if (op.failFn) gate?.reject(new Error("fn failed"));
              else gate?.resolve();
              await call;
              await flushMicrotasks();
              callerPhase[op.caller] = "Idle";
              trace.step(snapshot(), "finish_use", [op.caller]);
              break;
            }
            case "fire_grace_timer": {
              if (timers.size === 0) continue;
              const [id, fn] = [...timers.entries()][0]!;
              timers.delete(id);
              fn();
              await flushMicrotasks();
              trace.step(snapshot(), "grace_timer_fires", []);
              break;
            }
          }
        }

        if (prepareState.pending != null) {
          const d = prepareState.pending;
          prepareState.pending = null;
          d.reject(new Error("drain"));
          await flushMicrotasks(20);
        }
        for (const c of ["C1", "C2", "C3"] as const) {
          if (fnGates[c] != null) {
            fnGates[c].resolve();
            delete fnGates[c];
          }
          if (inflightCalls[c] != null) {
            await inflightCalls[c];
            delete inflightCalls[c];
          }
          callerPhase[c] = "Idle";
        }
        for (const [id, fn] of Array.from(timers.entries())) {
          timers.delete(id);
          fn();
        }
        await flushMicrotasks();
        assert.equal(
          workspacesCreated,
          workspacesCleaned,
          `leaked workspace: created=${workspacesCreated} cleaned=${workspacesCleaned}`,
        );
        assert.equal(activeWorkspaceCleaned, false, "cleaned workspace while active");
        assert.equal(doubleCleanup, false, "workspace cleaned twice");
      } finally {
        globalThis.setTimeout = origSetTimeout;
        globalThis.clearTimeout = origClearTimeout;
        globalThis.fetch = origFetch;
      }

      await assertConforms(trace, { spec: SPEC_PATH, model: "safe" });
    }).run({
      ...options,
      name: "view-cache-conformance",
      testCommand: "npm run fuzz -- view-cache",
    });
  },
};
