import type { Pool, PoolClient } from "pg";
import {
  parsePgNonNegBigint,
  parsePgOptionalPositiveBigint,
  parsePgPositiveBigint,
} from "../db/decode.ts";
import { lockLeaseForShare } from "../db/leaseFence.ts";
import { withTransaction } from "../db/postgres.ts";
import { AppError } from "../errors/appError.ts";
import type {
  FindingLedgerV2,
  LeaseFenceToken,
  LedgerFindingRecord,
  LedgerFindingStatus,
  LedgerReceiptKind,
  TenantScope,
} from "../security/contracts.ts";
import { isCheckFailingSeverity, type ReviewFinding } from "./reviewSchema.ts";

export type FindingLedgerSource = "thread" | "summary";

export interface ExtendedLedgerFindingRecord extends LedgerFindingRecord {
  readonly endLine?: number;
  readonly source?: FindingLedgerSource;
  readonly commentId?: number;
  readonly botUserId?: number;
}

export interface FindingLedgerReceiptRecord {
  readonly findingId: string;
  readonly scope: TenantScope;
  readonly kind: LedgerReceiptKind;
  readonly receiptSha: string;
  readonly actorUserId: number | null;
  readonly actorLogin: string;
  readonly reason?: string;
  readonly workItemId: string;
  readonly leaseEpoch: number;
  readonly createdAt: string;
}

export interface LegacyBotFindingCandidate {
  readonly findingId: string;
  readonly fingerprint: string;
  readonly file: string;
  readonly line: number;
  readonly endLine?: number;
  readonly severity: LedgerFindingRecord["severity"];
  readonly title: string;
  readonly status?: LedgerFindingStatus;
  readonly source: FindingLedgerSource;
  readonly commentId?: number;
  readonly threadNodeId?: string;
  readonly headSha: string;
  readonly authorUserId: number | null | undefined;
  readonly authorType: string | null | undefined;
}

export interface LegacyBotFindingImportResult {
  readonly importedCount: number;
  readonly rejectedCount: number;
  readonly skippedExistingCount: number;
}

export interface FindingLedgerV2Store extends FindingLedgerV2 {
  listExtendedFindings(scope: TenantScope): Promise<readonly ExtendedLedgerFindingRecord[]>;
  upsertExtendedFindings(
    scope: TenantScope,
    findings: readonly ExtendedLedgerFindingRecord[],
    fence: LeaseFenceToken,
  ): Promise<void>;
  recordVerifiedReceipt(params: {
    readonly scope: TenantScope;
    readonly findingId: string;
    readonly kind: LedgerReceiptKind;
    readonly actorLogin: string;
    readonly actorUserId: number | null;
    readonly headSha: string;
    readonly reason?: string;
    readonly fence: LeaseFenceToken;
  }): Promise<ExtendedLedgerFindingRecord | null>;
  listReceipts(
    scope: TenantScope,
    findingId?: string,
  ): Promise<readonly FindingLedgerReceiptRecord[]>;
  importLegacyBotFindings(params: {
    readonly scope: TenantScope;
    readonly botUserId: number;
    readonly candidates: readonly LegacyBotFindingCandidate[];
    readonly fence: LeaseFenceToken;
  }): Promise<LegacyBotFindingImportResult>;
}

const RECEIPT_SHA_RE = /^[0-9a-f]{40,64}$/;

export function reviewSeverityToLedgerSeverity(
  severity: ReviewFinding["severity"],
): LedgerFindingRecord["severity"] {
  switch (severity) {
    case "P0":
      return "critical";
    case "P1":
      return "high";
    case "P2":
      return "medium";
    case "P3":
      return "low";
    default: {
      const exhaustive: never = severity;
      return exhaustive;
    }
  }
}

export function ledgerSeverityToReviewSeverity(
  severity: LedgerFindingRecord["severity"],
): ReviewFinding["severity"] {
  switch (severity) {
    case "critical":
      return "P0";
    case "high":
      return "P1";
    case "medium":
      return "P2";
    case "low":
    case "info":
      return "P3";
    default: {
      const exhaustive: never = severity;
      return exhaustive;
    }
  }
}

export function isLedgerSeverityBlocking(
  severity: LedgerFindingRecord["severity"],
  checkFailSeverity: ReviewFinding["severity"] = "P2",
): boolean {
  if (severity === "info") return false;
  return isCheckFailingSeverity(ledgerSeverityToReviewSeverity(severity), checkFailSeverity);
}

export function isVerifiedLegacyBotFindingAuthor(
  candidate: Pick<LegacyBotFindingCandidate, "authorUserId" | "authorType">,
  botUserId: number,
): boolean {
  if (!Number.isSafeInteger(botUserId) || botUserId <= 0) return false;
  if (candidate.authorType !== "Bot") return false;
  return (
    typeof candidate.authorUserId === "number" &&
    Number.isSafeInteger(candidate.authorUserId) &&
    candidate.authorUserId === botUserId
  );
}

function validateScope(scope: TenantScope): void {
  if (
    !Number.isSafeInteger(scope.installationId) ||
    scope.installationId <= 0 ||
    !Number.isSafeInteger(scope.repoId) ||
    scope.repoId <= 0 ||
    !Number.isSafeInteger(scope.prNumber) ||
    scope.prNumber <= 0 ||
    scope.owner.trim().length === 0 ||
    scope.repo.trim().length === 0
  ) {
    throw new AppError({
      domain: "agent_work",
      kind: "invalid_payload",
      message:
        "FindingLedgerV2 requires a positive installationId, repoId, prNumber, owner, and repo.",
      context: {
        installationId: scope.installationId,
        repoId: scope.repoId,
        prNumber: scope.prNumber,
      },
    });
  }
}

function assertSameScope(expected: TenantScope, actual: TenantScope, findingId: string): void {
  if (
    expected.installationId !== actual.installationId ||
    expected.repoId !== actual.repoId ||
    expected.prNumber !== actual.prNumber
  ) {
    throw new AppError({
      domain: "agent_work",
      kind: "invalid_payload",
      message: `Finding ${findingId} scope does not match target tenant scope.`,
      context: {
        findingId,
        expectedInstallationId: expected.installationId,
        actualInstallationId: actual.installationId,
        expectedRepoId: expected.repoId,
        actualRepoId: actual.repoId,
        expectedPrNumber: expected.prNumber,
        actualPrNumber: actual.prNumber,
      },
    });
  }
}

function validateFence(fence: LeaseFenceToken): void {
  if (
    fence.workItemId.trim().length === 0 ||
    !Number.isSafeInteger(fence.leaseEpoch) ||
    fence.leaseEpoch < 0
  ) {
    throw new AppError({
      domain: "agent_work",
      kind: "invalid_payload",
      message:
        "FindingLedgerV2 mutations require a non-empty workItemId and non-negative integer leaseEpoch.",
      context: { workItemId: fence.workItemId, leaseEpoch: fence.leaseEpoch },
    });
  }
}

function validateReceiptSha(headSha: string): string {
  const normalized = headSha.trim().toLowerCase();
  if (!RECEIPT_SHA_RE.test(normalized)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "invalid_sha",
      message:
        "FindingLedgerV2 receipt requires an exact 40-to-64 character lowercase hex commit SHA.",
      context: { headSha },
    });
  }
  return normalized;
}

function normalizeFindingLine(line: number): number {
  if (!Number.isSafeInteger(line) || line < 0) {
    throw new AppError({
      domain: "agent_work",
      kind: "invalid_payload",
      message: `Finding line must be a non-negative integer; received ${line}.`,
    });
  }
  return line;
}

function normalizeEndLine(line: number, endLine: number | undefined): number {
  const resolved = endLine ?? line;
  if (!Number.isSafeInteger(resolved) || resolved < line) {
    throw new AppError({
      domain: "agent_work",
      kind: "invalid_payload",
      message: `Finding endLine (${resolved}) must be an integer >= line (${line}).`,
    });
  }
  return resolved;
}

function toBaseRecord(record: ExtendedLedgerFindingRecord): LedgerFindingRecord {
  return {
    id: record.id,
    scope: record.scope,
    fingerprint: record.fingerprint,
    path: record.path,
    line: record.line,
    severity: record.severity,
    title: record.title,
    status: record.status,
    headSha: record.headSha,
    workItemId: record.workItemId,
    ...(record.threadId != null ? { threadId: record.threadId } : {}),
    updatedAt: record.updatedAt,
  };
}

function scopeKey(scope: TenantScope): string {
  return `${scope.installationId}:${scope.repoId}:${scope.prNumber}`;
}

function findingKey(scope: TenantScope, findingId: string): string {
  return `${scopeKey(scope)}:${findingId}`;
}

type StoredMemoryFinding = {
  readonly record: ExtendedLedgerFindingRecord;
  readonly leaseEpoch: number;
};

export class InMemoryFindingLedgerV2 implements FindingLedgerV2Store {
  private readonly findings = new Map<string, StoredMemoryFinding>();
  private readonly receipts: FindingLedgerReceiptRecord[] = [];

  async listFindings(scope: TenantScope): Promise<readonly LedgerFindingRecord[]> {
    return (await this.listExtendedFindings(scope)).map(toBaseRecord);
  }

  async listExtendedFindings(scope: TenantScope): Promise<readonly ExtendedLedgerFindingRecord[]> {
    validateScope(scope);
    const prefix = `${scopeKey(scope)}:`;
    const rows: ExtendedLedgerFindingRecord[] = [];
    for (const [key, entry] of this.findings) {
      if (key.startsWith(prefix)) rows.push(entry.record);
    }
    return rows.toSorted((left, right) => left.id.localeCompare(right.id));
  }

  async upsertFindings(
    scope: TenantScope,
    findings: readonly LedgerFindingRecord[],
    fence: LeaseFenceToken,
  ): Promise<void> {
    await this.upsertExtendedFindings(scope, findings, fence);
  }

  async upsertExtendedFindings(
    scope: TenantScope,
    findings: readonly ExtendedLedgerFindingRecord[],
    fence: LeaseFenceToken,
  ): Promise<void> {
    validateScope(scope);
    validateFence(fence);
    const now = new Date().toISOString();
    const staged: Array<{ readonly key: string; readonly entry: StoredMemoryFinding }> = [];
    for (const finding of findings) {
      assertSameScope(scope, finding.scope, finding.id);
      const line = normalizeFindingLine(finding.line);
      const endLine = normalizeEndLine(line, finding.endLine);
      const key = findingKey(scope, finding.id);
      const existing = this.findings.get(key);
      if (existing != null && fence.leaseEpoch < existing.leaseEpoch) {
        throw new AppError({
          domain: "agent_work",
          kind: "pr_actor_lease_lost",
          message: `Lease epoch ${fence.leaseEpoch} is behind stored epoch ${existing.leaseEpoch} for finding ${finding.id}.`,
          context: {
            findingId: finding.id,
            leaseEpoch: fence.leaseEpoch,
            storedLeaseEpoch: existing.leaseEpoch,
          },
        });
      }
      staged.push({
        key,
        entry: {
          leaseEpoch: fence.leaseEpoch,
          record: {
            id: finding.id,
            scope,
            fingerprint: finding.fingerprint,
            path: finding.path,
            line,
            endLine,
            severity: finding.severity,
            title: finding.title,
            status: finding.status,
            headSha: finding.headSha,
            workItemId: fence.workItemId,
            source: finding.source ?? existing?.record.source ?? "thread",
            ...(finding.threadId != null
              ? { threadId: finding.threadId }
              : existing?.record.threadId != null
                ? { threadId: existing.record.threadId }
                : {}),
            ...(finding.commentId != null
              ? { commentId: finding.commentId }
              : existing?.record.commentId != null
                ? { commentId: existing.record.commentId }
                : {}),
            botUserId: finding.botUserId ?? existing?.record.botUserId ?? 0,
            updatedAt: finding.updatedAt || now,
          },
        },
      });
    }
    for (const item of staged) {
      this.findings.set(item.key, item.entry);
    }
  }

  async recordReceipt(params: {
    readonly scope: TenantScope;
    readonly findingId: string;
    readonly kind: LedgerReceiptKind;
    readonly actorLogin: string;
    readonly headSha: string;
    readonly reason?: string;
    readonly fence: LeaseFenceToken;
  }): Promise<LedgerFindingRecord | null> {
    const updated = await this.recordVerifiedReceipt({
      ...params,
      actorUserId: null,
    });
    return updated == null ? null : toBaseRecord(updated);
  }

  async recordVerifiedReceipt(params: {
    readonly scope: TenantScope;
    readonly findingId: string;
    readonly kind: LedgerReceiptKind;
    readonly actorLogin: string;
    readonly actorUserId: number | null;
    readonly headSha: string;
    readonly reason?: string;
    readonly fence: LeaseFenceToken;
  }): Promise<ExtendedLedgerFindingRecord | null> {
    validateScope(params.scope);
    validateFence(params.fence);
    const receiptSha = validateReceiptSha(params.headSha);
    if (params.actorLogin.trim().length === 0) {
      throw new AppError({
        domain: "agent_work",
        kind: "invalid_payload",
        message: "FindingLedgerV2 receipt requires a non-empty actorLogin.",
      });
    }
    if (
      params.actorUserId != null &&
      (!Number.isSafeInteger(params.actorUserId) || params.actorUserId <= 0)
    ) {
      throw new AppError({
        domain: "agent_work",
        kind: "invalid_payload",
        message: "FindingLedgerV2 receipt actorUserId must be a positive integer when provided.",
      });
    }
    const key = findingKey(params.scope, params.findingId);
    const existing = this.findings.get(key);
    if (existing == null) return null;
    if (params.fence.leaseEpoch < existing.leaseEpoch) {
      throw new AppError({
        domain: "agent_work",
        kind: "pr_actor_lease_lost",
        message: `Lease epoch ${params.fence.leaseEpoch} is behind stored epoch ${existing.leaseEpoch} for finding ${params.findingId}.`,
        context: {
          findingId: params.findingId,
          leaseEpoch: params.fence.leaseEpoch,
          storedLeaseEpoch: existing.leaseEpoch,
        },
      });
    }
    const now = new Date().toISOString();
    const updatedRecord: ExtendedLedgerFindingRecord = {
      ...existing.record,
      status: params.kind,
      headSha: receiptSha,
      workItemId: params.fence.workItemId,
      updatedAt: now,
    };
    this.findings.set(key, { record: updatedRecord, leaseEpoch: params.fence.leaseEpoch });
    this.receipts.push({
      findingId: params.findingId,
      scope: params.scope,
      kind: params.kind,
      receiptSha,
      actorUserId: params.actorUserId,
      actorLogin: params.actorLogin,
      ...(params.reason != null ? { reason: params.reason } : {}),
      workItemId: params.fence.workItemId,
      leaseEpoch: params.fence.leaseEpoch,
      createdAt: now,
    });
    return updatedRecord;
  }

  async listReceipts(
    scope: TenantScope,
    findingId?: string,
  ): Promise<readonly FindingLedgerReceiptRecord[]> {
    validateScope(scope);
    const targetScope = scopeKey(scope);
    return this.receipts.filter(
      (receipt) =>
        scopeKey(receipt.scope) === targetScope &&
        (findingId == null || receipt.findingId === findingId),
    );
  }

  async importLegacyBotFindings(params: {
    readonly scope: TenantScope;
    readonly botUserId: number;
    readonly candidates: readonly LegacyBotFindingCandidate[];
    readonly fence: LeaseFenceToken;
  }): Promise<LegacyBotFindingImportResult> {
    validateScope(params.scope);
    validateFence(params.fence);
    if (!Number.isSafeInteger(params.botUserId) || params.botUserId <= 0) {
      return {
        importedCount: 0,
        rejectedCount: params.candidates.length,
        skippedExistingCount: 0,
      };
    }
    let importedCount = 0;
    let rejectedCount = 0;
    let skippedExistingCount = 0;
    const now = new Date().toISOString();
    for (const candidate of params.candidates) {
      if (!isVerifiedLegacyBotFindingAuthor(candidate, params.botUserId)) {
        rejectedCount += 1;
        continue;
      }
      const key = findingKey(params.scope, candidate.findingId);
      if (this.findings.has(key)) {
        skippedExistingCount += 1;
        continue;
      }
      const line = normalizeFindingLine(candidate.line);
      const endLine = normalizeEndLine(line, candidate.endLine);
      this.findings.set(key, {
        leaseEpoch: params.fence.leaseEpoch,
        record: {
          id: candidate.findingId,
          scope: params.scope,
          fingerprint: candidate.fingerprint,
          path: candidate.file,
          line,
          endLine,
          severity: candidate.severity,
          title: candidate.title,
          status: candidate.status ?? "open",
          headSha: candidate.headSha,
          workItemId: params.fence.workItemId,
          source: candidate.source,
          ...(candidate.threadNodeId != null ? { threadId: candidate.threadNodeId } : {}),
          ...(candidate.commentId != null ? { commentId: candidate.commentId } : {}),
          botUserId: params.botUserId,
          updatedAt: now,
        },
      });
      importedCount += 1;
    }
    return { importedCount, rejectedCount, skippedExistingCount };
  }
}

type FindingLedgerRow = {
  readonly installation_id: string | number;
  readonly repo_id: string | number;
  readonly owner: string;
  readonly repo: string;
  readonly pr_number: number;
  readonly finding_id: string;
  readonly fingerprint: string;
  readonly status: LedgerFindingStatus;
  readonly severity: LedgerFindingRecord["severity"];
  readonly file: string;
  readonly line: number;
  readonly end_line: number;
  readonly title: string;
  readonly source: FindingLedgerSource;
  readonly comment_id: string | number | null;
  readonly thread_node_id: string | null;
  readonly bot_user_id: string | number;
  readonly head_sha: string;
  readonly work_item_id: string;
  readonly lease_epoch: string | number;
  readonly updated_at: Date | string;
};

type FindingReceiptRow = {
  readonly installation_id: string | number;
  readonly repo_id: string | number;
  readonly owner: string;
  readonly repo: string;
  readonly pr_number: number;
  readonly finding_id: string;
  readonly kind: LedgerReceiptKind;
  readonly receipt_sha: string;
  readonly actor_user_id: string | number | null;
  readonly actor_login: string;
  readonly reason: string | null;
  readonly work_item_id: string;
  readonly lease_epoch: string | number;
  readonly created_at: Date | string;
};

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function rowToExtendedRecord(row: FindingLedgerRow): ExtendedLedgerFindingRecord {
  const commentId = parsePgOptionalPositiveBigint(row.comment_id, "comment_id") ?? undefined;
  return {
    id: row.finding_id,
    scope: {
      installationId: parsePgPositiveBigint(row.installation_id, "installation_id"),
      repoId: parsePgPositiveBigint(row.repo_id, "repo_id"),
      owner: row.owner,
      repo: row.repo,
      prNumber: row.pr_number,
    },
    fingerprint: row.fingerprint,
    path: row.file,
    line: row.line,
    endLine: row.end_line,
    severity: row.severity,
    title: row.title,
    status: row.status,
    headSha: row.head_sha,
    workItemId: row.work_item_id,
    source: row.source,
    ...(row.thread_node_id != null ? { threadId: row.thread_node_id } : {}),
    ...(commentId != null ? { commentId } : {}),
    botUserId: parsePgNonNegBigint(row.bot_user_id, "bot_user_id"),
    updatedAt: toIsoString(row.updated_at),
  };
}

function isPool(client: Pool | PoolClient): client is Pool {
  return "end" in client && typeof client.end === "function" && !("release" in client);
}

async function runAtomic<T>(
  poolOrClient: Pool | PoolClient,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (isPool(poolOrClient)) return withTransaction(poolOrClient, fn);
  return fn(poolOrClient);
}

export class PostgresFindingLedgerV2 implements FindingLedgerV2Store {
  private readonly db: Pool | PoolClient;

  constructor(db: Pool | PoolClient) {
    this.db = db;
  }

  async listFindings(scope: TenantScope): Promise<readonly LedgerFindingRecord[]> {
    return (await this.listExtendedFindings(scope)).map(toBaseRecord);
  }

  async listExtendedFindings(scope: TenantScope): Promise<readonly ExtendedLedgerFindingRecord[]> {
    validateScope(scope);
    const { rows } = await this.db.query<FindingLedgerRow>(
      `SELECT installation_id, repo_id, owner, repo, pr_number, finding_id, fingerprint,
              status, severity, file, line, end_line, title, source, comment_id,
              thread_node_id, bot_user_id, head_sha, work_item_id, lease_epoch, updated_at
         FROM finding_ledger_v2
        WHERE installation_id = $1 AND repo_id = $2 AND pr_number = $3
        ORDER BY finding_id ASC`,
      [scope.installationId, scope.repoId, scope.prNumber],
    );
    return rows.map(rowToExtendedRecord);
  }

  async upsertFindings(
    scope: TenantScope,
    findings: readonly LedgerFindingRecord[],
    fence: LeaseFenceToken,
    options?: { readonly leaseWorkType?: "review" | "verification" | "description" },
  ): Promise<void> {
    await this.upsertExtendedFindings(scope, findings, fence, options);
  }

  async upsertExtendedFindings(
    scope: TenantScope,
    findings: readonly ExtendedLedgerFindingRecord[],
    fence: LeaseFenceToken,
    options?: { readonly leaseWorkType?: "review" | "verification" | "description" },
  ): Promise<void> {
    validateScope(scope);
    validateFence(fence);
    if (findings.length === 0) return;

    const dedupedById = new Map<
      string,
      {
        readonly finding_id: string;
        readonly fingerprint: string;
        readonly status: LedgerFindingStatus;
        readonly severity: LedgerFindingRecord["severity"];
        readonly file: string;
        readonly line: number;
        readonly end_line: number;
        readonly title: string;
        readonly source: FindingLedgerSource | null;
        readonly comment_id: number | null;
        readonly thread_node_id: string | null;
        readonly bot_user_id: number;
        readonly head_sha: string;
      }
    >();
    for (const finding of findings) {
      assertSameScope(scope, finding.scope, finding.id);
      const line = normalizeFindingLine(finding.line);
      const endLine = normalizeEndLine(line, finding.endLine);
      dedupedById.set(finding.id, {
        finding_id: finding.id,
        fingerprint: finding.fingerprint,
        status: finding.status,
        severity: finding.severity,
        file: finding.path,
        line,
        end_line: endLine,
        title: finding.title,
        source: finding.source ?? null,
        comment_id: finding.commentId ?? null,
        thread_node_id: finding.threadId ?? null,
        bot_user_id: finding.botUserId ?? 0,
        head_sha: finding.headSha,
      });
    }
    const batchPayload = [...dedupedById.values()];
    const dedupedCount = batchPayload.length;

    await runAtomic(this.db, async (client) => {
      await lockLeaseForShare(client, fence);
      const result = await client.query<{ finding_id: string }>(
        `WITH incoming AS (
           SELECT r.finding_id,
                  r.fingerprint,
                  r.status,
                  r.severity,
                  r.file,
                  r.line,
                  r.end_line,
                  r.title,
                  r.source,
                  r.comment_id,
                  r.thread_node_id,
                  r.bot_user_id,
                  r.head_sha
             FROM jsonb_to_recordset($8::jsonb) AS r(
               finding_id text,
               fingerprint text,
               status text,
               severity text,
               file text,
               line integer,
               end_line integer,
               title text,
               source text,
               comment_id bigint,
               thread_node_id text,
               bot_user_id bigint,
               head_sha text
             )
         ),
         upserted AS (
           INSERT INTO finding_ledger_v2 (
             installation_id, repo_id, owner, repo, pr_number, finding_id, fingerprint,
             status, severity, file, line, end_line, title, source, comment_id,
             thread_node_id, bot_user_id, head_sha, work_item_id, lease_epoch,
             lease_work_type, updated_at
           )
           SELECT $1, $2, $3, $4, $5,
                  i.finding_id, i.fingerprint, i.status, i.severity, i.file, i.line, i.end_line,
                  i.title, COALESCE(i.source, 'thread'), i.comment_id, i.thread_node_id,
                  i.bot_user_id, i.head_sha, $6, $7, $9, now()
             FROM incoming AS i
           ON CONFLICT (installation_id, repo_id, pr_number, finding_id)
           DO UPDATE SET
             owner = EXCLUDED.owner,
             repo = EXCLUDED.repo,
             fingerprint = EXCLUDED.fingerprint,
             status = CASE
               WHEN finding_ledger_v2.status = 'dismissed' AND EXCLUDED.status = 'open'
               THEN 'dismissed'
               ELSE EXCLUDED.status
             END,
             severity = EXCLUDED.severity,
             file = EXCLUDED.file,
             line = EXCLUDED.line,
             end_line = EXCLUDED.end_line,
             title = EXCLUDED.title,
             source = COALESCE(
               (SELECT i.source FROM incoming i WHERE i.finding_id = EXCLUDED.finding_id),
               finding_ledger_v2.source
             ),
             comment_id = COALESCE(EXCLUDED.comment_id, finding_ledger_v2.comment_id),
             thread_node_id = COALESCE(EXCLUDED.thread_node_id, finding_ledger_v2.thread_node_id),
             bot_user_id = CASE
               WHEN EXCLUDED.bot_user_id > 0 THEN EXCLUDED.bot_user_id
               ELSE finding_ledger_v2.bot_user_id
             END,
             head_sha = EXCLUDED.head_sha,
             work_item_id = EXCLUDED.work_item_id,
             lease_epoch = EXCLUDED.lease_epoch,
             lease_work_type = COALESCE(EXCLUDED.lease_work_type, finding_ledger_v2.lease_work_type),
             updated_at = now()
           WHERE finding_ledger_v2.lease_work_type IS DISTINCT FROM EXCLUDED.lease_work_type
              OR finding_ledger_v2.lease_epoch <= EXCLUDED.lease_epoch
           RETURNING finding_id
         )
         SELECT finding_id FROM upserted`,
        [
          scope.installationId,
          scope.repoId,
          scope.owner,
          scope.repo,
          scope.prNumber,
          fence.workItemId,
          fence.leaseEpoch,
          JSON.stringify(batchPayload),
          options?.leaseWorkType ?? null,
        ],
      );
      if (result.rows.length < dedupedCount) {
        throw new AppError({
          domain: "agent_work",
          kind: "pr_actor_lease_lost",
          message: `Lease epoch ${fence.leaseEpoch} is stale for finding ledger upsert.`,
          context: { leaseEpoch: fence.leaseEpoch, workItemId: fence.workItemId },
        });
      }
    });
  }

  async recordMaintainerDismissal(params: {
    readonly scope: TenantScope;
    readonly findingId: string;
    readonly actorLogin: string;
    readonly actorUserId: number | null;
    readonly reason?: string;
    readonly webhookEventId: string;
  }): Promise<ExtendedLedgerFindingRecord | null> {
    validateScope(params.scope);
    if (params.actorLogin.trim().length === 0) {
      throw new AppError({
        domain: "agent_work",
        kind: "invalid_payload",
        message: "FindingLedgerV2 dismissal requires a non-empty actorLogin.",
      });
    }
    if (
      params.actorUserId != null &&
      (!Number.isSafeInteger(params.actorUserId) || params.actorUserId <= 0)
    ) {
      throw new AppError({
        domain: "agent_work",
        kind: "invalid_payload",
        message: "FindingLedgerV2 dismissal actorUserId must be a positive integer when provided.",
      });
    }

    return runAtomic(this.db, async (client) => {
      const updated = await client.query<FindingLedgerRow>(
        `WITH locked AS (
           SELECT installation_id, repo_id, pr_number, finding_id, head_sha, lease_epoch
             FROM finding_ledger_v2
            WHERE installation_id = $1 AND repo_id = $2 AND pr_number = $3 AND finding_id = $4
            FOR UPDATE
         ),
         receipt AS (
           INSERT INTO finding_ledger_receipts (
             installation_id, repo_id, pr_number, finding_id, kind, receipt_sha,
             actor_user_id, actor_login, reason, work_item_id, lease_epoch
           )
           SELECT l.installation_id, l.repo_id, l.pr_number, l.finding_id, 'dismissed',
                  l.head_sha, $5, $6, $7, $8, l.lease_epoch
             FROM locked l
           ON CONFLICT (installation_id, repo_id, pr_number, finding_id, kind, receipt_sha)
           DO NOTHING
         )
         UPDATE finding_ledger_v2 AS f
            SET status = 'dismissed',
                updated_at = now()
           FROM locked AS l
          WHERE f.installation_id = l.installation_id
            AND f.repo_id = l.repo_id
            AND f.pr_number = l.pr_number
            AND f.finding_id = l.finding_id
         RETURNING f.installation_id, f.repo_id, f.owner, f.repo, f.pr_number, f.finding_id,
                   f.fingerprint, f.status, f.severity, f.file, f.line, f.end_line, f.title,
                   f.source, f.comment_id, f.thread_node_id, f.bot_user_id, f.head_sha,
                   f.work_item_id, f.lease_epoch, f.updated_at`,
        [
          params.scope.installationId,
          params.scope.repoId,
          params.scope.prNumber,
          params.findingId,
          params.actorUserId,
          params.actorLogin,
          params.reason ?? null,
          params.webhookEventId,
        ],
      );
      const row = updated.rows[0];
      return row == null ? null : rowToExtendedRecord(row);
    });
  }

  async recordReceipt(params: {
    readonly scope: TenantScope;
    readonly findingId: string;
    readonly kind: LedgerReceiptKind;
    readonly actorLogin: string;
    readonly headSha: string;
    readonly reason?: string;
    readonly fence: LeaseFenceToken;
  }): Promise<LedgerFindingRecord | null> {
    const updated = await this.recordVerifiedReceipt({
      ...params,
      actorUserId: null,
    });
    return updated == null ? null : toBaseRecord(updated);
  }

  async recordVerifiedReceipt(params: {
    readonly scope: TenantScope;
    readonly findingId: string;
    readonly kind: LedgerReceiptKind;
    readonly actorLogin: string;
    readonly actorUserId: number | null;
    readonly headSha: string;
    readonly reason?: string;
    readonly fence: LeaseFenceToken;
  }): Promise<ExtendedLedgerFindingRecord | null> {
    validateScope(params.scope);
    validateFence(params.fence);
    const receiptSha = validateReceiptSha(params.headSha);
    if (params.actorLogin.trim().length === 0) {
      throw new AppError({
        domain: "agent_work",
        kind: "invalid_payload",
        message: "FindingLedgerV2 receipt requires a non-empty actorLogin.",
      });
    }
    if (
      params.actorUserId != null &&
      (!Number.isSafeInteger(params.actorUserId) || params.actorUserId <= 0)
    ) {
      throw new AppError({
        domain: "agent_work",
        kind: "invalid_payload",
        message: "FindingLedgerV2 receipt actorUserId must be a positive integer when provided.",
      });
    }

    return runAtomic(this.db, async (client) => {
      await lockLeaseForShare(client, params.fence);
      const locked = await client.query<{
        lease_epoch: string | number;
        lease_work_type: string | null;
      }>(
        `SELECT lease_epoch, lease_work_type
           FROM finding_ledger_v2
          WHERE installation_id = $1 AND repo_id = $2 AND pr_number = $3 AND finding_id = $4
          FOR UPDATE`,
        [params.scope.installationId, params.scope.repoId, params.scope.prNumber, params.findingId],
      );
      const existing = locked.rows[0];
      if (existing == null) return null;
      const storedEpoch = parsePgNonNegBigint(existing.lease_epoch, "lease_epoch");
      if (existing.lease_work_type == null && params.fence.leaseEpoch < storedEpoch) {
        throw new AppError({
          domain: "agent_work",
          kind: "pr_actor_lease_lost",
          message: `Lease epoch ${params.fence.leaseEpoch} is behind stored epoch ${storedEpoch} for finding ${params.findingId}.`,
          context: {
            findingId: params.findingId,
            leaseEpoch: params.fence.leaseEpoch,
            storedLeaseEpoch: storedEpoch,
          },
        });
      }
      await client.query(
        `INSERT INTO finding_ledger_receipts (
           installation_id, repo_id, pr_number, finding_id, kind, receipt_sha,
           actor_user_id, actor_login, reason, work_item_id, lease_epoch
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (installation_id, repo_id, pr_number, finding_id, kind, receipt_sha)
         DO NOTHING`,
        [
          params.scope.installationId,
          params.scope.repoId,
          params.scope.prNumber,
          params.findingId,
          params.kind,
          receiptSha,
          params.actorUserId,
          params.actorLogin,
          params.reason ?? null,
          params.fence.workItemId,
          params.fence.leaseEpoch,
        ],
      );
      const updated = await client.query<FindingLedgerRow>(
        `UPDATE finding_ledger_v2
            SET status = $5,
                head_sha = $6,
                work_item_id = $7,
                lease_epoch = $8,
                updated_at = now()
          WHERE installation_id = $1 AND repo_id = $2 AND pr_number = $3 AND finding_id = $4
          RETURNING installation_id, repo_id, owner, repo, pr_number, finding_id, fingerprint,
                    status, severity, file, line, end_line, title, source, comment_id,
                    thread_node_id, bot_user_id, head_sha, work_item_id, lease_epoch, updated_at`,
        [
          params.scope.installationId,
          params.scope.repoId,
          params.scope.prNumber,
          params.findingId,
          params.kind,
          receiptSha,
          params.fence.workItemId,
          params.fence.leaseEpoch,
        ],
      );
      const row = updated.rows[0];
      return row == null ? null : rowToExtendedRecord(row);
    });
  }

  async listReceipts(
    scope: TenantScope,
    findingId?: string,
  ): Promise<readonly FindingLedgerReceiptRecord[]> {
    validateScope(scope);
    const { rows } = await this.db.query<FindingReceiptRow>(
      `SELECT r.installation_id, r.repo_id, f.owner, f.repo, r.pr_number, r.finding_id,
              r.kind, r.receipt_sha, r.actor_user_id, r.actor_login, r.reason,
              r.work_item_id, r.lease_epoch, r.created_at
         FROM finding_ledger_receipts r
         JOIN finding_ledger_v2 f
           ON f.installation_id = r.installation_id
          AND f.repo_id = r.repo_id
          AND f.pr_number = r.pr_number
          AND f.finding_id = r.finding_id
        WHERE r.installation_id = $1
          AND r.repo_id = $2
          AND r.pr_number = $3
          AND ($4::text IS NULL OR r.finding_id = $4)
        ORDER BY r.created_at ASC, r.id ASC`,
      [scope.installationId, scope.repoId, scope.prNumber, findingId ?? null],
    );
    return rows.map((row) => ({
      findingId: row.finding_id,
      scope: {
        installationId: parsePgPositiveBigint(row.installation_id, "installation_id"),
        repoId: parsePgPositiveBigint(row.repo_id, "repo_id"),
        owner: row.owner,
        repo: row.repo,
        prNumber: row.pr_number,
      },
      kind: row.kind,
      receiptSha: row.receipt_sha,
      actorUserId: parsePgOptionalPositiveBigint(row.actor_user_id, "actor_user_id"),
      actorLogin: row.actor_login,
      ...(row.reason != null ? { reason: row.reason } : {}),
      workItemId: row.work_item_id,
      leaseEpoch: parsePgNonNegBigint(row.lease_epoch, "lease_epoch"),
      createdAt: toIsoString(row.created_at),
    }));
  }

  async importLegacyBotFindings(params: {
    readonly scope: TenantScope;
    readonly botUserId: number;
    readonly candidates: readonly LegacyBotFindingCandidate[];
    readonly fence: LeaseFenceToken;
  }): Promise<LegacyBotFindingImportResult> {
    validateScope(params.scope);
    validateFence(params.fence);
    if (!Number.isSafeInteger(params.botUserId) || params.botUserId <= 0) {
      return {
        importedCount: 0,
        rejectedCount: params.candidates.length,
        skippedExistingCount: 0,
      };
    }
    let rejectedCount = 0;
    const validCandidates: Array<{
      readonly finding_id: string;
      readonly fingerprint: string;
      readonly status: LedgerFindingStatus;
      readonly severity: LedgerFindingRecord["severity"];
      readonly file: string;
      readonly line: number;
      readonly end_line: number;
      readonly title: string;
      readonly source: FindingLedgerSource;
      readonly comment_id: number | null;
      readonly thread_node_id: string | null;
      readonly head_sha: string;
    }> = [];
    for (const candidate of params.candidates) {
      if (!isVerifiedLegacyBotFindingAuthor(candidate, params.botUserId)) {
        rejectedCount += 1;
        continue;
      }
      const line = normalizeFindingLine(candidate.line);
      const endLine = normalizeEndLine(line, candidate.endLine);
      validCandidates.push({
        finding_id: candidate.findingId,
        fingerprint: candidate.fingerprint,
        status: candidate.status ?? "open",
        severity: candidate.severity,
        file: candidate.file,
        line,
        end_line: endLine,
        title: candidate.title,
        source: candidate.source,
        comment_id: candidate.commentId ?? null,
        thread_node_id: candidate.threadNodeId ?? null,
        head_sha: candidate.headSha,
      });
    }
    if (validCandidates.length === 0) {
      return { importedCount: 0, rejectedCount, skippedExistingCount: 0 };
    }
    let importedCount = 0;
    await runAtomic(this.db, async (client) => {
      await lockLeaseForShare(client, params.fence);
      const inserted = await client.query<{ finding_id: string }>(
        `INSERT INTO finding_ledger_v2 (
           installation_id, repo_id, owner, repo, pr_number, finding_id, fingerprint,
           status, severity, file, line, end_line, title, source, comment_id,
           thread_node_id, bot_user_id, head_sha, work_item_id, lease_epoch
         )
         SELECT $1, $2, $3, $4, $5,
                r.finding_id, r.fingerprint, r.status, r.severity, r.file, r.line, r.end_line,
                r.title, r.source, r.comment_id, r.thread_node_id, $6, r.head_sha, $7, $8
           FROM jsonb_to_recordset($9::jsonb) AS r(
             finding_id text,
             fingerprint text,
             status text,
             severity text,
             file text,
             line integer,
             end_line integer,
             title text,
             source text,
             comment_id bigint,
             thread_node_id text,
             head_sha text
           )
         ON CONFLICT (installation_id, repo_id, pr_number, finding_id) DO NOTHING
         RETURNING finding_id`,
        [
          params.scope.installationId,
          params.scope.repoId,
          params.scope.owner,
          params.scope.repo,
          params.scope.prNumber,
          params.botUserId,
          params.fence.workItemId,
          params.fence.leaseEpoch,
          JSON.stringify(validCandidates),
        ],
      );
      importedCount = inserted.rows.length;
    });
    const skippedExistingCount = Math.max(0, validCandidates.length - importedCount);
    return { importedCount, rejectedCount, skippedExistingCount };
  }
}
