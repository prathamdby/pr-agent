import { AppError } from "../errors/appError.ts";
import { httpStatus } from "./githubErrors.ts";

export const installationOperations = [
  "pullRequestsRead",
  "contentsRead",
  "contentsWrite",
  "reviewWrite",
  "commentsWrite",
  "checksRead",
  "checksWrite",
  "statusesRead",
  "statusesWrite",
  "actionsRead",
  "labelsRead",
  "labelsWrite",
  "reactionsWrite",
] as const;
export type InstallationOperation = (typeof installationOperations)[number];
export type CapabilityAvailability = "available" | "denied" | "unknown";
export type InstallationPermissions = Readonly<Record<string, string>>;
export function parseInstallationPermissions(value: unknown): InstallationPermissions | undefined {
  if (typeof value !== "object" || value == null || Array.isArray(value)) return undefined;
  const permissions: Record<string, string> = {};
  for (const [key, grant] of Object.entries(value)) {
    if (
      key === "__proto__" ||
      key === "constructor" ||
      key === "prototype" ||
      (grant !== "read" && grant !== "write" && grant !== "admin")
    )
      return undefined;
    if (
      grant === "admin" &&
      Object.values(permissionAlternatives).some((alternatives) =>
        alternatives.some(([permission]) => permission === key),
      )
    )
      return undefined;
    permissions[key] = grant;
  }
  return permissions;
}
export type InstallationCapabilityScope = {
  readonly appId: string | number;
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
};
export type InstallationCapabilities = {
  readonly scope: InstallationCapabilityScope;
  readonly generation: string;
  readonly availability: Readonly<Record<InstallationOperation, CapabilityAvailability>>;
  readonly permissions?: InstallationPermissions;
};

const permissionAlternatives: Record<InstallationOperation, readonly [string, "read" | "write"][]> =
  {
    pullRequestsRead: [["pull_requests", "read"]],
    contentsRead: [["contents", "read"]],
    contentsWrite: [["contents", "write"]],
    reviewWrite: [["pull_requests", "write"]],
    commentsWrite: [
      ["issues", "write"],
      ["pull_requests", "write"],
    ],
    checksRead: [["checks", "read"]],
    checksWrite: [["checks", "write"]],
    statusesRead: [["statuses", "read"]],
    statusesWrite: [["statuses", "write"]],
    actionsRead: [["actions", "read"]],
    labelsRead: [
      ["issues", "read"],
      ["pull_requests", "read"],
    ],
    labelsWrite: [
      ["issues", "write"],
      ["pull_requests", "write"],
    ],
    reactionsWrite: [
      ["issues", "write"],
      ["pull_requests", "write"],
    ],
  };
export const essentialInstallationOperations = [
  "pullRequestsRead",
  "contentsRead",
  "reviewWrite",
  "commentsWrite",
] as const satisfies readonly InstallationOperation[];

function uniformCapabilities(
  scope: InstallationCapabilityScope,
  generation: string,
  value: CapabilityAvailability,
): InstallationCapabilities {
  return {
    scope,
    generation,
    availability: operationAvailability(() => value),
  };
}

function operationAvailability(
  access: (operation: InstallationOperation) => CapabilityAvailability,
): Record<InstallationOperation, CapabilityAvailability> {
  return {
    pullRequestsRead: access("pullRequestsRead"),
    contentsRead: access("contentsRead"),
    contentsWrite: access("contentsWrite"),
    reviewWrite: access("reviewWrite"),
    commentsWrite: access("commentsWrite"),
    checksRead: access("checksRead"),
    checksWrite: access("checksWrite"),
    statusesRead: access("statusesRead"),
    statusesWrite: access("statusesWrite"),
    actionsRead: access("actionsRead"),
    labelsRead: access("labelsRead"),
    labelsWrite: access("labelsWrite"),
    reactionsWrite: access("reactionsWrite"),
  };
}
export function availableInstallationCapabilities(
  scope: InstallationCapabilityScope,
  generation = "0",
): InstallationCapabilities {
  return uniformCapabilities(scope, generation, "available");
}
export function deniedInstallationCapabilities(
  scope: InstallationCapabilityScope,
  generation: string,
): InstallationCapabilities {
  return uniformCapabilities(scope, generation, "denied");
}
export function unknownInstallationCapabilities(
  scope: InstallationCapabilityScope,
  generation: string,
): InstallationCapabilities {
  return uniformCapabilities(scope, generation, "unknown");
}
export function installationCapabilitiesFromPermissions(params: {
  readonly scope: InstallationCapabilityScope;
  readonly generation: string;
  readonly permissions: InstallationPermissions;
}): InstallationCapabilities {
  const availability = operationAvailability((operation) =>
    permissionAlternatives[operation].some(([permission, required]) => {
      const grant = params.permissions[permission];
      return grant === "write" || (required === "read" && grant === "read");
    })
      ? "available"
      : "denied",
  );
  return { ...params, availability };
}
export function capabilityObservationUnconfirmed(
  availability: Partial<Record<InstallationOperation, CapabilityAvailability>>,
): boolean {
  return Object.values(availability).includes("unknown");
}
export function essentialCapabilitiesDenied(observation: InstallationCapabilities) {
  return essentialInstallationOperations.filter(
    (operation) => observation.availability[operation] === "denied",
  );
}
export function assertEssentialInstallationCapabilities(observation: InstallationCapabilities) {
  const denied = essentialCapabilitiesDenied(observation);
  if (denied.length) {
    throw new AppError({
      domain: "github",
      kind: "essential_access_denied",
      message: "GitHub installation lacks essential repository access",
      context: { operations: denied, ...observation.scope, generation: observation.generation },
    });
  }
  if (essentialInstallationOperations.some((op) => observation.availability[op] === "unknown")) {
    throw new AppError({
      domain: "github",
      kind: "preflight_unavailable",
      message: "GitHub installation access could not be confirmed",
    });
  }
}
export type ReviewCapabilityPolicy = {
  readonly observation: InstallationCapabilities;
  access(operation: InstallationOperation): CapabilityAvailability;
  deny(operation: InstallationOperation): Promise<void>;
};
export function createReviewCapabilityPolicy(
  observation: InstallationCapabilities,
  onDenied?: (operation: InstallationOperation) => Promise<void>,
): ReviewCapabilityPolicy {
  const denied = new Set<InstallationOperation>();
  return {
    observation,
    access: (operation) => (denied.has(operation) ? "denied" : observation.availability[operation]),
    async deny(operation) {
      if (denied.has(operation)) return;
      denied.add(operation);
      await onDenied?.(operation);
    },
  };
}

export type ScopedPermissionMap = Readonly<Record<string, "read" | "write">>;

export const SURFACE_SCOPED_PERMISSIONS: ScopedPermissionMap = {
  contents: "read",
  pull_requests: "write",
  issues: "write",
  checks: "write",
  statuses: "write",
  actions: "read",
  metadata: "read",
};

const surfacePermissionOrder = Object.keys(SURFACE_SCOPED_PERMISSIONS);

export function minimalInstallationPermissions(
  permissions: InstallationPermissions,
): ScopedPermissionMap {
  const minimal: Record<string, "read" | "write"> = {};
  for (const permission of surfacePermissionOrder) {
    const grant = permissions[permission];
    if (grant !== "read" && grant !== "write") continue;
    const target = SURFACE_SCOPED_PERMISSIONS[permission];
    minimal[permission] = target === "read" ? "read" : grant;
  }
  return minimal;
}

export function surfacePermissionsForAvailability(
  availability: Partial<Record<InstallationOperation, CapabilityAvailability>>,
): ScopedPermissionMap {
  const requested: Record<string, "read" | "write"> = {};
  const request = (permission: string, grant: "read" | "write") => {
    if (!Object.hasOwn(SURFACE_SCOPED_PERMISSIONS, permission)) return;
    const target = SURFACE_SCOPED_PERMISSIONS[permission];
    const clamped = target === "read" ? "read" : grant;
    if (requested[permission] !== "write") requested[permission] = clamped;
  };
  const available = (operation: InstallationOperation) => availability[operation] === "available";
  if (available("reviewWrite")) request("pull_requests", "write");
  else if (available("pullRequestsRead")) request("pull_requests", "read");
  if (available("contentsWrite")) request("contents", "write");
  else if (available("contentsRead")) request("contents", "read");
  if (available("checksWrite")) request("checks", "write");
  else if (available("checksRead")) request("checks", "read");
  if (available("statusesWrite")) request("statuses", "write");
  else if (available("statusesRead")) request("statuses", "read");
  if (available("actionsRead")) request("actions", "read");
  const pullRequestsWrite = requested.pull_requests === "write";
  if (
    !pullRequestsWrite &&
    (available("commentsWrite") || available("labelsWrite") || available("reactionsWrite"))
  ) {
    request("issues", "write");
  }
  if (!pullRequestsWrite && available("labelsRead") && requested.pull_requests === undefined) {
    request("issues", "read");
  }
  if (Object.keys(requested).length > 0) request("metadata", "read");
  return requested;
}

export function isConfirmedCapabilityDenial(error: unknown): boolean {
  if (httpStatus(error) !== 403 || !(error instanceof Error)) return false;
  return /resource not accessible by integration|resource not accessible by personal access token|insufficient permissions/i.test(
    error.message,
  );
}
