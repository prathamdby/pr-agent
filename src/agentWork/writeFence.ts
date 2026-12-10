import type { Pool, PoolClient } from "pg";
import type { PrSurfaceMutationBoundary } from "../github/prSurface.ts";
import { assertPrActorLeaseHeld } from "./prActorLease.ts";
import { WORK_QUEUES, type WorkType } from "./types.ts";

export const UNLEASED_WORK_TYPES = ["ask"] as const satisfies readonly WorkType[];

const unleasedWorkTypes: ReadonlySet<string> = new Set(UNLEASED_WORK_TYPES);
const unleasedBrand = Symbol("unleased");
const unfencedBrand = Symbol("unfenced");

export type LeaseFence = { readonly kind: "lease"; readonly epoch: number };

export type UnleasedFence = { readonly kind: "unleased"; readonly brand: typeof unleasedBrand };

export type WriteFence = LeaseFence | UnleasedFence;

export type UnfencedSurface = { readonly kind: "unfenced"; readonly brand: typeof unfencedBrand };

export type SurfaceFence = PrSurfaceMutationBoundary | UnfencedSurface;

const unleasedWorkTypesHas = (type: string): boolean => unleasedWorkTypes.has(type);

function isWorkType(type: string): type is WorkType {
  return Object.prototype.hasOwnProperty.call(WORK_QUEUES, type);
}

export function leasedWorkQueues(): readonly string[] {
  const queues: string[] = [];
  for (const type of Object.keys(WORK_QUEUES)) {
    if (!isWorkType(type) || unleasedWorkTypesHas(type)) continue;
    queues.push(WORK_QUEUES[type]);
  }
  return queues;
}

export function leaseBinding(
  type: WorkType,
  queue: string,
): { readonly prActorLease?: { readonly queue: string } } {
  if (unleasedWorkTypesHas(type)) return {};
  return {
    prActorLease: { queue },
  };
}

export function unleasedFence(): UnleasedFence {
  return {
    kind: "unleased",
    brand: unleasedBrand,
  };
}

export function unfencedSurface(): UnfencedSurface {
  return {
    kind: "unfenced",
    brand: unfencedBrand,
  };
}

export function isUnfencedSurface(fence: SurfaceFence): fence is UnfencedSurface {
  return "kind" in fence;
}

export function fenceForEpoch(epoch: number | null | undefined): WriteFence {
  if (typeof epoch === "number") return { kind: "lease", epoch };
  return unleasedFence();
}

function epochOf(fence: WriteFence | number | null | undefined): number | null {
  if (typeof fence === "number") return fence;
  if (fence == null || fence.kind === "unleased") return null;
  return fence.epoch;
}

export async function fencedWrite<T>(
  client: Pool | PoolClient,
  workItemId: string,
  fence: WriteFence | number | null | undefined,
  checks: {
    readonly before: boolean;
    readonly rejected?: (result: T) => boolean;
  },
  write: () => Promise<T>,
): Promise<T> {
  const leaseEpoch = epochOf(fence);
  if (checks.before && leaseEpoch != null) {
    await assertPrActorLeaseHeld(client, workItemId, leaseEpoch);
  }
  const result = await write();
  if (leaseEpoch != null && checks.rejected?.(result)) {
    await assertPrActorLeaseHeld(client, workItemId, leaseEpoch);
  }
  return result;
}
