import type { AgentRunnerToolExecutor } from "../../agent/providers/interface.ts";
import type { PiSession } from "../../agent/runtime/types.ts";
import type { OrchestratorPhaseRef } from "./phaseToolPolicy.ts";
import type { SpecialistId } from "./orchestratorTypes.ts";
import type { SpecialistReport } from "./specialistReport.ts";

export type PublishThreadSessionBinding = {
  readonly setSource: (source: SpecialistId) => void;
  readonly setReport: (report: SpecialistReport) => void;
  readonly getCallCount: () => number;
};

export type JudgmentLane = {
  readonly kind: "primary" | "dedicated";
  readonly session: PiSession;
  readonly phaseRef: OrchestratorPhaseRef;
  readonly publishThread: PublishThreadSessionBinding;
  readonly declareDuplicate: AgentRunnerToolExecutor;
  bootstrapPending: boolean;
};

type LaneWaiter = (lane: JudgmentLane | null) => void;

async function bounded<T>(promise: Promise<T>, deadlineMs: number) {
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0)
    return ((
      pinnedReturn:
        | { readonly kind: "deadline" }
        | { readonly kind: "settled"; readonly value: T }
        | { readonly kind: "rejected" },
    ) => pinnedReturn)({ kind: "deadline" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    promise.then(
      (value) => ({ kind: "settled" as const, value }),
      () => ({ kind: "rejected" as const }),
    ),
    new Promise<{ readonly kind: "deadline" }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "deadline" }), remainingMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  return result;
}

export function createJudgmentLanePool(params: {
  readonly primary: JudgmentLane | null;
  readonly maxLanes: number;
  readonly createDedicated: () => Promise<JudgmentLane | null>;
  readonly onDedicatedCreated?: () => void;
}) {
  const dedicated: JudgmentLane[] = [];
  const busy = new Set<JudgmentLane>();
  const waiters: LaneWaiter[] = [];
  const inflight = new Set<Promise<JudgmentLane | null>>();
  const disposed = new Set<PiSession>();
  let creating = 0;
  let stopped = false;

  const laneTotal = () => (params.primary != null ? 1 : 0) + dedicated.length + creating;

  const takeIdle = () => {
    if (stopped) return ((pinnedReturn: JudgmentLane | null) => pinnedReturn)(null);
    const primary = params.primary;
    if (primary && !busy.has(primary)) {
      busy.add(primary);
      return ((pinnedReturn: JudgmentLane | null) => pinnedReturn)(primary);
    }
    for (const lane of dedicated) {
      if (!busy.has(lane)) {
        busy.add(lane);
        return ((pinnedReturn: JudgmentLane | null) => pinnedReturn)(lane);
      }
    }
    return ((pinnedReturn: JudgmentLane | null) => pinnedReturn)(null);
  };

  const hasFutureLane = () =>
    (params.primary != null && busy.has(params.primary)) ||
    dedicated.some((lane) => busy.has(lane)) ||
    creating > 0;

  const failWaiters = () => {
    const pending = waiters.splice(0);
    for (const waiter of pending) waiter(null);
  };

  const enqueue = () =>
    new Promise<JudgmentLane | null>((resolve) => {
      waiters.push(resolve);
    });

  const startCreate = () => {
    const creation = params.createDedicated().then(
      (lane) => lane,
      () => null,
    );
    inflight.add(creation);
    void creation.finally(() => {
      inflight.delete(creation);
    });
    return creation;
  };

  const settleCreated = (lane: JudgmentLane | null) => {
    creating -= 1;
    if (stopped) {
      if (lane) {
        if (!dedicated.includes(lane)) dedicated.push(lane);
        void lane.session.abort().catch(() => undefined);
      }
      failWaiters();
      return ((pinnedReturn: Promise<JudgmentLane | null>) => pinnedReturn)(Promise.resolve(null));
    }
    if (lane) {
      if (!dedicated.includes(lane)) dedicated.push(lane);
      busy.add(lane);
      return ((pinnedReturn: Promise<JudgmentLane | null>) => pinnedReturn)(Promise.resolve(lane));
    }
    const idle = takeIdle();
    if (idle)
      return ((pinnedReturn: Promise<JudgmentLane | null>) => pinnedReturn)(Promise.resolve(idle));
    if (hasFutureLane()) return enqueue();
    failWaiters();
    return ((pinnedReturn: Promise<JudgmentLane | null>) => pinnedReturn)(Promise.resolve(null));
  };

  const acquire = () => {
    const idle = takeIdle();
    if (idle)
      return ((pinnedReturn: Promise<JudgmentLane | null>) => pinnedReturn)(Promise.resolve(idle));
    if (stopped)
      return ((pinnedReturn: Promise<JudgmentLane | null>) => pinnedReturn)(Promise.resolve(null));
    if (laneTotal() < params.maxLanes) {
      creating += 1;
      params.onDedicatedCreated?.();
      return startCreate().then(settleCreated);
    }
    return enqueue();
  };

  const release = (lane: JudgmentLane) => {
    if (stopped) {
      busy.delete(lane);
      return;
    }
    const waiter = waiters.shift();
    if (waiter) {
      busy.add(lane);
      waiter(lane);
      return;
    }
    busy.delete(lane);
  };

  const abortSession = async (session: PiSession, returnByMs: number) => {
    const aborting = session.abort().catch(() => undefined);
    await bounded(aborting, returnByMs);
    void aborting.catch(() => undefined);
  };

  const abortAll = async (returnByMs: number) => {
    stopped = true;
    failWaiters();
    const sessions = new Set<PiSession>(dedicated.map((lane) => lane.session));
    const pending = [...inflight];
    await Promise.all(
      pending.map(async (creation) => {
        const settled = await bounded(creation, returnByMs);
        if (settled.kind === "settled" && settled.value) {
          if (!dedicated.includes(settled.value)) dedicated.push(settled.value);
          sessions.add(settled.value.session);
          return;
        }
        void creation.then((lane) => {
          if (!lane) return;
          if (!dedicated.includes(lane)) dedicated.push(lane);
          void lane.session.abort().catch(() => undefined);
        });
      }),
    );
    await Promise.all([...sessions].map((session) => abortSession(session, returnByMs)));
  };

  const disposeAll = async () => {
    stopped = true;
    failWaiters();
    for (const lane of dedicated) {
      if (disposed.has(lane.session)) continue;
      disposed.add(lane.session);
      await lane.session.dispose().catch(() => undefined);
    }
  };

  return ((pinnedReturn: {
    readonly acquire: () => Promise<JudgmentLane | null>;
    readonly release: (lane: JudgmentLane) => void;
    readonly abortAll: (returnByMs: number) => Promise<void>;
    readonly disposeAll: () => Promise<void>;
  }) => pinnedReturn)({ acquire, release, abortAll, disposeAll });
}
