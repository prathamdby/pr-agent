import type { TenantScope } from "../security/contracts.ts";

export type TokenRole = "clone_ro" | "read_api" | "publish_review" | "resolve_thread";

export interface ScopedInstallationToken {
  readonly token: string;
  readonly role: TokenRole;
  readonly installationId: number;
  readonly repositoryIds: readonly number[];
  readonly expiresAt: string;
  readonly permissions: Readonly<Record<string, "read" | "write">>;
}

export interface GitHubTokenBroker {
  mint(params: {
    readonly scope: TenantScope;
    readonly role: TokenRole;
  }): Promise<ScopedInstallationToken>;
  revoke?(token: ScopedInstallationToken): Promise<void>;
}
