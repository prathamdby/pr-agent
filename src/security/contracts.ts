export interface TenantScope {
  readonly installationId: number;
  readonly repoId: number;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
}

export interface LeaseFenceToken {
  readonly workItemId: string;
  readonly leaseEpoch: number;
}

export type RepoPermissionLevel = "admin" | "maintain" | "write" | "triage" | "read" | "none";

export type ActorCapability =
  | "fork_admission"
  | "review_trigger"
  | "describe_trigger"
  | "verification_trigger"
  | "ask_trigger"
  | "cancel_work"
  | "dismiss_finding";

export type ActorAdmissionDecision =
  | {
      readonly allowed: true;
      readonly actorLogin: string;
      readonly permission: RepoPermissionLevel;
      readonly capability: ActorCapability;
      readonly reason: string;
    }
  | {
      readonly allowed: false;
      readonly actorLogin: string;
      readonly permission: RepoPermissionLevel;
      readonly capability: ActorCapability;
      readonly reason: string;
      readonly code: "insufficient_permission" | "untrusted_fork" | "bot_actor" | "unknown_actor";
    };

export interface ActorAdmissionPolicy {
  evaluate(input: {
    readonly scope: TenantScope;
    readonly actorLogin: string;
    readonly actorType?: string;
    readonly permission: RepoPermissionLevel;
    readonly capability: ActorCapability;
    readonly isForkPr?: boolean;
  }): ActorAdmissionDecision;
}

export interface PrMutationTarget {
  readonly scope: TenantScope;
  readonly headSha?: string;
  readonly fence: LeaseFenceToken;
}

export type GitSandboxMode = "auto" | "strict" | "off";

export interface GitGatewayRequest {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly sandboxMode?: GitSandboxMode;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface GitGatewayResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly sandboxed: boolean;
  readonly durationMs: number;
}

export interface GitGateway {
  exec(request: GitGatewayRequest): Promise<GitGatewayResult>;
}

export interface WorkspaceVfsPathPolicy {
  readonly rootDir: string;
  readonly allowSymlinks?: boolean;
  readonly maxFileBytes: number;
  readonly deniedPathPatterns?: readonly string[];
}

export interface WorkspaceVfsReadResult {
  readonly path: string;
  readonly content: string;
  readonly byteLength: number;
  readonly truncated: boolean;
}

export interface WorkspaceVFS {
  readonly policy: WorkspaceVfsPathPolicy;
  resolvePath(relativePath: string): string;
  readFile(
    relativePath: string,
    options?: { readonly maxBytes?: number; readonly signal?: AbortSignal },
  ): Promise<WorkspaceVfsReadResult>;
  stat(relativePath: string): Promise<{
    readonly exists: boolean;
    readonly isFile: boolean;
    readonly isDirectory: boolean;
    readonly byteLength: number;
  }>;
}

export type LedgerFindingStatus = "open" | "fixed" | "dismissed" | "superseded";

export interface LedgerFindingRecord {
  readonly id: string;
  readonly scope: TenantScope;
  readonly fingerprint: string;
  readonly path: string;
  readonly line: number;
  readonly severity: "critical" | "high" | "medium" | "low" | "info";
  readonly title: string;
  readonly status: LedgerFindingStatus;
  readonly headSha: string;
  readonly workItemId: string;
  readonly threadId?: string;
  readonly updatedAt: string;
}

export type LedgerReceiptKind = "fixed" | "dismissed";

export interface FindingLedgerV2 {
  listFindings(scope: TenantScope): Promise<readonly LedgerFindingRecord[]>;
  upsertFindings(
    scope: TenantScope,
    findings: readonly LedgerFindingRecord[],
    fence: LeaseFenceToken,
  ): Promise<void>;
  recordReceipt(params: {
    readonly scope: TenantScope;
    readonly findingId: string;
    readonly kind: LedgerReceiptKind;
    readonly actorLogin: string;
    readonly headSha: string;
    readonly reason?: string;
    readonly fence: LeaseFenceToken;
  }): Promise<LedgerFindingRecord | null>;
}

export interface VerdictDecisionInput {
  readonly scope: TenantScope;
  readonly headSha: string;
  readonly findings: readonly LedgerFindingRecord[];
  readonly previousVerdict?: "approve" | "request_changes" | "comment" | null;
}

export interface VerdictDecision {
  readonly verdict: "approve" | "request_changes" | "comment";
  readonly blockingFindingIds: readonly string[];
  readonly openFindingCount: number;
  readonly reason: string;
}

export interface VerdictAuthority {
  decide(input: VerdictDecisionInput): VerdictDecision;
}

export interface NonceEnvelopeBlock {
  readonly label: string;
  readonly trust: "trusted" | "untrusted";
  readonly content: string;
}

export interface NoncePromptEnvelope {
  readonly nonce: string;
  wrap(block: NonceEnvelopeBlock): string;
  containsNonce(text: string): boolean;
}

export interface SecretRegistry {
  register(secret: string): void;
  registerMany(secrets: readonly string[]): void;
  redact(text: string): string;
}

export type EgressSurface =
  | "github_markdown"
  | "github_title"
  | "evlog"
  | "posthog"
  | "postgres_artifact"
  | "ci_summary";

export interface EgressGateway {
  sanitizeText(surface: EgressSurface, text: string): string;
  sanitizeRecord<T extends Readonly<Record<string, unknown>>>(
    surface: EgressSurface,
    record: T,
  ): Readonly<Record<string, unknown>>;
}
