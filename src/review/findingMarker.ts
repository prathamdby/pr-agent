import crypto from "node:crypto";
import type { Pool } from "pg";
import { withSessionLock } from "../db/sessionLock.ts";
import { AppError, errorMessage } from "../errors/appError.ts";
import { logWarn } from "../evlog.ts";
import type { PrConversationComment, PrSurface } from "../github/prSurface.ts";
import type {
  ListReviewThreadResolutionResult,
  ReviewThreadSnapshot,
  ReviewThreadSnapshotComment,
} from "../github/reviewThreadResolution.ts";
import { neutralizeMarkerEcho } from "../prompts/shared.ts";
import { POSTGRES_LOCK_TIMEOUT_MS, REVIEW_SUMMARY_SENTINEL } from "../settings/index.ts";
import { isFindingSource, type FindingSource } from "./orchestrator/orchestratorTypes.ts";
import type { ReviewFinding } from "./reviewSchema.ts";

export { neutralizeMarkerEcho };

export type FindingId = string & { readonly __brand: "FindingId" };
export type FindingSeverity = ReviewFinding["severity"];

export type FindingMarker = {
  readonly id: FindingId;
  readonly lens: FindingSource;
  readonly severity: FindingSeverity;
  readonly reopens?: FindingId;
};

export type FindingRowMarker = FindingMarker & {
  readonly path: string;
  readonly line: number | null;
  readonly title: string;
};

export type FindingReceipt =
  | { readonly kind: "duplicate"; readonly id: FindingId; readonly canonical: FindingId }
  | { readonly kind: "fixed" | "dismissed"; readonly id: FindingId };

export type VerifiedBotAuthor = {
  readonly authorType?: string | null;
  readonly authorUserId?: number | null;
  readonly userId?: number | null;
};

export type OwnedComment = VerifiedBotAuthor & {
  readonly body: string;
  readonly authorLogin?: string | null;
};

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ID_BODY_CHARS = 26;
const FINDING_ID_RE = /^[fl]_[0-9A-HJKMNP-TV-Z]{26}$/;
const MARKER_VERSION = "1";
const FINDING_MARKER_RE =
  /^<!-- pr-agent:finding v=(\S+) id=(\S+) lens=(\S+) sev=(\S+)(?: reopens=(\S+))? -->$/gm;
const FINDING_ROW_RE =
  /<!-- pr-agent:finding-row v=(\S+) id=(\S+) lens=(\S+) sev=(\S+) path=(\S+) line=(\S+) title=(\S+)(?: reopens=(\S+))? -->/g;
const RECEIPT_RE =
  /^<!-- pr-agent:receipt v=(\S+) kind=(duplicate|fixed|dismissed) id=(\S+)(?: canonical=(\S+))? -->$/gm;

function base32(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let out = "";
  for (let index = 0; index < ID_BODY_CHARS; index += 1) {
    out = CROCKFORD[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out;
}

export function isFindingId(value: string): value is FindingId {
  return FINDING_ID_RE.test(value);
}

function findingId(prefix: "f" | "l", bytes: Uint8Array): FindingId {
  const value = `${prefix}_${base32(bytes)}`;
  if (!isFindingId(value)) throw new Error("minted finding id is malformed");
  return value;
}

export function mintFindingId(): FindingId {
  return findingId("f", crypto.randomBytes(16));
}

function findingIdFromMaterial(prefix: "f" | "l", material: string) {
  const digest = crypto.createHash("sha256").update(material).digest();
  return findingId(prefix, digest.subarray(0, 16));
}

export function derivedFindingId(material: readonly string[]) {
  return findingIdFromMaterial("f", material.join("\0"));
}

export function legacyFindingId(threadNodeId: string) {
  return findingIdFromMaterial("l", threadNodeId);
}

function isFindingSeverity(value: string): value is FindingSeverity {
  return value === "P0" || value === "P1" || value === "P2" || value === "P3";
}

export function isBotAuthor(
  author: VerifiedBotAuthor | null | undefined,
  botUserId: number | null | undefined,
): boolean {
  if (author == null) return false;
  if (typeof botUserId !== "number" || !Number.isSafeInteger(botUserId) || botUserId <= 0) {
    return false;
  }
  if (author.authorType !== "Bot") return false;
  const numericUserId = author.authorUserId ?? author.userId;
  return (
    typeof numericUserId === "number" &&
    Number.isSafeInteger(numericUserId) &&
    numericUserId === botUserId
  );
}

const OBJECTION_ANSWER_MARKER = /<!--\s*pr-agent:objection-answer\b[\s\S]*?-->/gi;

export function renderObjectionAnswerMarker(commentId: number, updatedAt: string): string {
  return `<!-- pr-agent:objection-answer v=1 c=${commentId} u=${updatedAt} -->`;
}

export function withoutObjectionAnswerMarkers(body: string): string {
  return body.replace(OBJECTION_ANSWER_MARKER, "");
}

export function commentCarriesObjectionAnswer(
  body: string,
  commentId: number,
  updatedAt: string,
): boolean {
  return body.includes(renderObjectionAnswerMarker(commentId, updatedAt));
}

export function renderFindingMarker(marker: FindingMarker): string {
  const reopens = marker.reopens == null ? "" : ` reopens=${marker.reopens}`;
  return `<!-- pr-agent:finding v=${MARKER_VERSION} id=${marker.id} lens=${marker.lens} sev=${marker.severity}${reopens} -->`;
}

function parseMarkerFields(
  version: string,
  rawId: string,
  rawLens: string,
  rawSeverity: string,
  rawReopens: string | undefined,
): FindingMarker | null {
  if (version !== MARKER_VERSION) return null;
  if (!isFindingId(rawId) || !isFindingSource(rawLens) || !isFindingSeverity(rawSeverity)) {
    return null;
  }
  if (rawReopens == null) return { id: rawId, lens: rawLens, severity: rawSeverity };
  if (!isFindingId(rawReopens)) return null;
  return { id: rawId, lens: rawLens, severity: rawSeverity, reopens: rawReopens };
}

export function parseOwnedFindingMarker(
  comment: OwnedComment & { readonly isRoot: boolean },
  botUserId: number,
): FindingMarker | null {
  if (!comment.isRoot || !isBotAuthor(comment, botUserId)) return null;
  const matches = [...comment.body.matchAll(FINDING_MARKER_RE)];
  const [match] = matches;
  if (matches.length !== 1 || match == null) return null;
  const [, version, rawId, rawLens, rawSeverity, rawReopens] = match;
  if (version == null || rawId == null || rawLens == null || rawSeverity == null) return null;
  return parseMarkerFields(version, rawId, rawLens, rawSeverity, rawReopens);
}

export function renderFindingRowMarker(row: FindingRowMarker): string {
  const reopens = row.reopens == null ? "" : ` reopens=${row.reopens}`;
  return `<!-- pr-agent:finding-row v=${MARKER_VERSION} id=${row.id} lens=${row.lens} sev=${row.severity} path=${encodeURIComponent(row.path)} line=${row.line ?? "-"} title=${encodeURIComponent(row.title)}${reopens} -->`;
}

function decoded(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function parseRowLine(value: string): number | null | undefined {
  if (value === "-") return null;
  if (!/^[1-9]\d*$/.test(value)) return undefined;
  return Number(value);
}

export function parseOwnedFindingRows(
  comment: OwnedComment,
  botUserId: number,
): FindingRowMarker[] {
  if (!isBotAuthor(comment, botUserId)) return [];
  return [...comment.body.matchAll(FINDING_ROW_RE)].flatMap((match) => {
    const [, version, rawId, rawLens, rawSeverity, rawPath, rawLine, rawTitle, rawReopens] = match;
    if (
      version == null ||
      rawId == null ||
      rawLens == null ||
      rawSeverity == null ||
      rawPath == null ||
      rawLine == null ||
      rawTitle == null
    ) {
      return [];
    }
    const marker = parseMarkerFields(version, rawId, rawLens, rawSeverity, rawReopens);
    const path = decoded(rawPath);
    const title = decoded(rawTitle);
    const line = parseRowLine(rawLine);
    if (marker == null || path == null || path.length === 0 || title == null || line === undefined)
      return [];
    return [{ ...marker, path, line, title }];
  });
}

export function renderReceipt(receipt: FindingReceipt): string {
  const canonical = receipt.kind === "duplicate" ? ` canonical=${receipt.canonical}` : "";
  return `<!-- pr-agent:receipt v=${MARKER_VERSION} kind=${receipt.kind} id=${receipt.id}${canonical} -->`;
}

export function parseOwnedReceipts(
  comments: readonly OwnedComment[],
  botUserId: number,
): FindingReceipt[] {
  return comments.flatMap((comment) => {
    if (!isBotAuthor(comment, botUserId)) return [];
    return [...comment.body.matchAll(RECEIPT_RE)].flatMap((match): FindingReceipt[] => {
      const [, version, kind, rawId, rawCanonical] = match;
      if (version !== MARKER_VERSION || rawId == null || !isFindingId(rawId)) return [];
      if (kind === "duplicate") {
        if (rawCanonical == null || !isFindingId(rawCanonical)) return [];
        return [{ kind, id: rawId, canonical: rawCanonical }];
      }
      if (rawCanonical != null) return [];
      return kind === "fixed" || kind === "dismissed" ? [{ kind, id: rawId }] : [];
    });
  });
}

export type ResolutionReceiptKind = "fixed" | "dismissed";

type ReceiptTarget = {
  readonly threadNodeId: string;
  readonly findingId: FindingId;
  readonly kind: ResolutionReceiptKind;
};

function hasPostedReceipt(
  comments: readonly ReviewThreadSnapshotComment[],
  botUserId: number,
  target: ReceiptTarget,
): boolean {
  return parseOwnedReceipts(comments, botUserId).some(
    (receipt) => receipt.kind === target.kind && receipt.id === target.findingId,
  );
}

export async function unpostedResolutionReceipt(
  surface: Pick<PrSurface, "getReviewThread">,
  params: ReceiptTarget & { readonly botUserId: number; readonly ownCommentId?: number },
): Promise<string | null> {
  const thread = await surface.getReviewThread(params.threadNodeId);
  const others = (thread?.comments ?? []).filter(
    (comment) => comment.databaseId !== params.ownCommentId,
  );
  return hasPostedReceipt(others, params.botUserId, params)
    ? null
    : `\n\n${renderReceipt({ kind: params.kind, id: params.findingId })}`;
}

export async function appendRootResolutionReceipt(
  surface: Pick<PrSurface, "getReviewThread" | "editReviewComment">,
  target: ReceiptTarget & { readonly botUserId: number },
): Promise<boolean> {
  const thread = await surface.getReviewThread(target.threadNodeId);
  const root = thread?.comments[0];
  if (thread == null || root == null || !isBotAuthor(root, target.botUserId)) return false;
  if (hasPostedReceipt(thread.comments, target.botUserId, target)) return false;
  return surface.editReviewComment(
    root.databaseId,
    `${root.body}\n${renderReceipt({ kind: target.kind, id: target.findingId })}`,
  );
}

export type ThreadMutationLock = <T>(apply: () => Promise<T>) => Promise<T>;

export function threadMutationLock(
  pool: Pool | undefined,
  resourceKey: string,
): ThreadMutationLock {
  if (pool == null) return (apply) => apply();
  return (apply) =>
    withSessionLock(
      pool,
      { kind: "thread_mutation", resourceKey },
      {
        mode: "wait",
        deadline: performance.now() + POSTGRES_LOCK_TIMEOUT_MS,
        capacityError: (poolMax) =>
          new AppError({
            domain: "agent_work",
            kind: "thread_mutation_lock_capacity",
            message: "Thread mutation needs a pool with at least two connections",
            context: { poolMax },
          }),
        timeoutError: new AppError({
          domain: "agent_work",
          kind: "thread_mutation_lock_timeout",
          message: "Thread mutation lock acquisition timed out",
          context: { timeoutMs: POSTGRES_LOCK_TIMEOUT_MS },
        }),
        onAcquireError: (error) => {
          throw error instanceof AppError
            ? error
            : new AppError({
                domain: "agent_work",
                kind: "thread_mutation_lock_failed",
                message: "Thread mutation lock acquisition failed",
                cause: error,
              });
        },
        onUnlockError: (error) => {
          logWarn("thread_mutation_unlock_failed", { resourceKey, message: errorMessage(error) });
        },
      },
      () => apply(),
    );
}

export type InventoryCompleteness = "complete" | "partial" | "unavailable" | "permission_denied";
export type FindingResolution = "fixed" | "dismissed" | "duplicate";
export type RenameMap = ReadonlyMap<string, string>;

export type InventoryFinding = {
  readonly id: FindingId;
  readonly source: "thread" | "summary";
  readonly legacy: boolean;
  readonly threadId?: string;
  readonly rootCommentId?: number;
  readonly url: string;
  readonly path: string;
  readonly previousPath?: string;
  readonly startLine: number | null;
  readonly line: number | null;
  readonly positionStale: boolean;
  readonly state: "open" | "resolved";
  readonly resolution?: FindingResolution;
  readonly hasOwnResolutionReceipt?: boolean;
  readonly aliasOf?: FindingId;
  readonly reopens?: FindingId;
  readonly lens: FindingSource | "unknown";
  readonly severity: FindingSeverity | "unknown";
  readonly title: string;
  readonly detail?: string;
  readonly createdAt: string;
  readonly hasHumanReplies: boolean;
  readonly commentsComplete: boolean;
  readonly fileDeleted: boolean;
};

export type FindingInventory = {
  readonly completeness: InventoryCompleteness;
  readonly summaryUrl?: string;
  readonly findings: ReadonlyMap<FindingId, InventoryFinding>;
  readonly sameIdCopies: readonly InventoryFinding[];
  readonly canonicalOf: (id: FindingId) => FindingId | null;
};

export type OpenReviewThread = {
  readonly findingId: string;
  readonly severity: string;
  readonly lens: string;
  readonly path: string;
  readonly previousPath?: string;
  readonly startLine: number | null;
  readonly endLine: number | null;
  readonly title: string;
  readonly detail?: string;
};

export type AcceptedOpenThread = {
  readonly id: FindingId;
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly title: string;
  readonly detail?: string;
  readonly severity: InventoryFinding["severity"];
  readonly lens: InventoryFinding["lens"];
};

export type InventoryPathContext = {
  readonly renames: RenameMap;
  readonly deletedPaths: ReadonlySet<string>;
  readonly botUserId?: number;
};

export type InventorySummaryComment = VerifiedBotAuthor & {
  readonly body: string;
  readonly authorLogin?: string | null;
  readonly url: string;
};

const FINDING_HEADING_RE = /^\*\*(P[0-3])\*\* · \*\*(.+?)\*\*\s*$/m;
const FINDING_DETAIL_CAP = 400;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const HTML_COMMENT_OPEN_RE = /<!--/gi;
const PROMPT_TO_FIX_BLOCK_RE =
  /<details>\s*<summary>\s*Prompt to fix[\s\S]*?<\/summary>[\s\S]*?<\/details>/gi;

export function capFindingDetail(text: string): string | undefined {
  const compact = neutralizeMarkerEcho(text)
    .replace(HTML_COMMENT_OPEN_RE, "&lt;!--")
    .replace(/\s+/g, " ")
    .trim();
  if (compact.length === 0) return undefined;
  if (compact.length <= FINDING_DETAIL_CAP) return compact;
  return `${compact.slice(0, FINDING_DETAIL_CAP - 1)}…`;
}

function visibleThreadDetail(body: string): string | undefined {
  const heading = /^\*\*P[0-3]\*\* · \*\*.+?\*\*\s*$/m.exec(body);
  const afterTitle =
    heading?.index != null
      ? body.slice(heading.index + heading[0].length)
      : body.slice(body.indexOf("\n") + 1);
  const stripped = afterTitle.replace(HTML_COMMENT_RE, "").replace(PROMPT_TO_FIX_BLOCK_RE, "");
  return capFindingDetail(stripped);
}

function parseHeading(
  body: string,
): { readonly severity: FindingSeverity; readonly title: string } | null {
  const match = FINDING_HEADING_RE.exec(body);
  if (match == null) return null;
  const [, severity, title] = match;
  if (severity == null || title == null || !isFindingSeverity(severity)) return null;
  return { severity, title: title.trim() };
}

function completenessOf(
  status: ListReviewThreadResolutionResult["status"],
  summaryComplete: boolean,
): InventoryCompleteness {
  switch (status) {
    case "ok":
      return summaryComplete ? "complete" : "partial";
    case "partial":
    case "unavailable":
    case "permission_denied":
      return status;
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

function openThreadFromInventory(finding: InventoryFinding): OpenReviewThread {
  return {
    findingId: finding.id,
    severity: finding.severity,
    lens: finding.lens,
    path: finding.path,
    ...(finding.previousPath != null ? { previousPath: finding.previousPath } : {}),
    startLine: finding.startLine,
    endLine: finding.line,
    title: neutralizeMarkerEcho(finding.title),
    ...(finding.detail != null ? { detail: finding.detail } : {}),
  };
}

export function openReviewThreads(
  inventory: FindingInventory,
  accepted: readonly AcceptedOpenThread[],
): readonly OpenReviewThread[] {
  const fromInventory = [...inventory.findings.values()]
    .filter((finding) => finding.state === "open")
    .map(openThreadFromInventory);
  const known = new Set(fromInventory.map((thread) => thread.findingId));
  const fromRun = accepted.flatMap((entry): OpenReviewThread[] => {
    if (known.has(entry.id)) return [];
    const detail = entry.detail == null ? undefined : capFindingDetail(entry.detail);
    return [
      {
        findingId: entry.id,
        severity: entry.severity,
        lens: entry.lens,
        path: entry.path,
        startLine: entry.startLine,
        endLine: entry.endLine,
        title: neutralizeMarkerEcho(entry.title),
        ...(detail != null ? { detail } : {}),
      },
    ];
  });
  return [...fromInventory, ...fromRun];
}

function placePath(
  rawPath: string,
  context: InventoryPathContext,
): Pick<InventoryFinding, "path" | "previousPath" | "fileDeleted"> {
  const renamed = context.renames.get(rawPath);
  const path = renamed ?? rawPath;
  return {
    path,
    ...(renamed != null && renamed !== rawPath ? { previousPath: rawPath } : {}),
    fileDeleted: context.deletedPaths.has(path),
  };
}

export function hasHumanReplies(
  thread: Pick<ReviewThreadSnapshot, "comments">,
  botUserId: number,
): boolean {
  return thread.comments.slice(1).some((reply) => !isBotAuthor(reply, botUserId));
}

function threadFinding(
  thread: ReviewThreadSnapshot,
  botUserId: number,
  context: InventoryPathContext,
): InventoryFinding | null {
  const [root] = thread.comments;
  if (root == null || thread.path == null || !isBotAuthor(root, botUserId)) return null;
  const marker = parseOwnedFindingMarker(
    {
      body: root.body,
      authorLogin: root.authorLogin,
      authorType: root.authorType,
      authorUserId: root.authorUserId,
      isRoot: true,
    },
    botUserId,
  );
  const heading = parseHeading(root.body);
  if (marker == null && heading == null) return null;
  const id = marker?.id ?? legacyFindingId(thread.threadNodeId);
  const receipts = parseOwnedReceipts(thread.comments, botUserId).filter(
    (receipt) => receipt.id === id,
  );
  const duplicate = receipts.find((receipt) => receipt.kind === "duplicate");
  const closing = receipts.findLast(
    (receipt) => receipt.kind === "fixed" || receipt.kind === "dismissed",
  );
  const resolution: FindingResolution | undefined = !thread.isResolved
    ? undefined
    : duplicate != null
      ? "duplicate"
      : closing?.kind === "fixed"
        ? "fixed"
        : "dismissed";
  const line = thread.line;
  const detail = visibleThreadDetail(root.body);
  return {
    id,
    source: "thread",
    legacy: marker == null,
    threadId: thread.threadNodeId,
    rootCommentId: thread.rootCommentId,
    url: root.url,
    ...placePath(thread.path, context),
    startLine: thread.startLine ?? line,
    line,
    positionStale: thread.isOutdated || line == null,
    state: thread.isResolved ? "resolved" : "open",
    ...(resolution != null ? { resolution } : {}),
    hasOwnResolutionReceipt: duplicate != null || closing != null,
    ...(duplicate?.kind === "duplicate" && duplicate.canonical !== id
      ? { aliasOf: duplicate.canonical }
      : {}),
    ...(marker?.reopens != null ? { reopens: marker.reopens } : {}),
    lens: marker?.lens ?? "unknown",
    severity: marker?.severity ?? heading?.severity ?? "unknown",
    title: heading?.title ?? root.body.split("\n")[0]?.trim() ?? "",
    ...(detail != null ? { detail } : {}),
    createdAt: root.createdAt,
    hasHumanReplies: hasHumanReplies(thread, botUserId),
    commentsComplete: thread.commentsComplete,
  };
}

function isOlder(left: InventoryFinding, right: InventoryFinding): boolean {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt;
  return (left.rootCommentId ?? 0) < (right.rootCommentId ?? 0);
}

function canonicalResolver(
  findings: ReadonlyMap<FindingId, InventoryFinding>,
): (id: FindingId) => FindingId | null {
  return (start) => {
    const seen = new Set<FindingId>();
    let current = findings.get(start);
    while (current != null) {
      if (seen.has(current.id)) return null;
      seen.add(current.id);
      if (current.aliasOf == null) return current.id;
      current = findings.get(current.aliasOf);
    }
    return null;
  };
}

const surfaceBotUserIds = new WeakMap<object, number>();

export function bindSurfaceBotUserId(surface: object, botUserId: number): void {
  if (Number.isSafeInteger(botUserId) && botUserId > 0) {
    surfaceBotUserIds.set(surface, botUserId);
  }
}

export function surfaceBotUserId(surface: object): number | undefined {
  return surfaceBotUserIds.get(surface);
}

export function buildFindingInventory(
  input: InventoryPathContext & {
    readonly threads: Pick<ListReviewThreadResolutionResult, "status" | "threads">;
    readonly summary: InventorySummaryComment | null;
    readonly summaryComplete: boolean;
    readonly botUserId: number;
  },
): FindingInventory {
  const findings = new Map<FindingId, InventoryFinding>();
  const sameIdCopies: InventoryFinding[] = [];
  if (!Number.isSafeInteger(input.botUserId) || input.botUserId <= 0) {
    return {
      completeness: "unavailable",
      summaryUrl: undefined,
      findings,
      sameIdCopies,
      canonicalOf: canonicalResolver(findings),
    };
  }
  for (const thread of input.threads.threads) {
    const finding = threadFinding(thread, input.botUserId, input);
    if (finding == null) continue;
    const existing = findings.get(finding.id);
    if (existing == null) {
      findings.set(finding.id, finding);
    } else if (isOlder(finding, existing)) {
      findings.set(finding.id, finding);
      sameIdCopies.push(existing);
    } else {
      sameIdCopies.push(finding);
    }
  }
  if (input.summary != null) {
    const summaryReceipts = parseOwnedReceipts([input.summary], input.botUserId);
    for (const row of parseOwnedFindingRows(input.summary, input.botUserId)) {
      if (findings.has(row.id)) continue;
      const duplicate = summaryReceipts.find(
        (receipt) => receipt.kind === "duplicate" && receipt.id === row.id,
      );
      const closing = summaryReceipts.findLast(
        (receipt) =>
          (receipt.kind === "fixed" || receipt.kind === "dismissed") && receipt.id === row.id,
      );
      const resolved = closing != null;
      findings.set(row.id, {
        id: row.id,
        source: "summary",
        legacy: false,
        url: input.summary.url,
        ...placePath(row.path, input),
        startLine: row.line,
        line: row.line,
        positionStale: row.line == null,
        state: resolved ? "resolved" : "open",
        ...(resolved
          ? { resolution: closing.kind }
          : duplicate?.kind === "duplicate"
            ? { resolution: "duplicate" as const }
            : {}),
        hasOwnResolutionReceipt: closing != null || duplicate != null,
        ...(duplicate?.kind === "duplicate" && duplicate.canonical !== row.id
          ? { aliasOf: duplicate.canonical }
          : {}),
        ...(row.reopens != null ? { reopens: row.reopens } : {}),
        lens: row.lens,
        severity: row.severity,
        title: row.title,
        createdAt: "",
        hasHumanReplies: false,
        commentsComplete: true,
      });
    }
  }
  return {
    completeness: completenessOf(input.threads.status, input.summaryComplete),
    summaryUrl: input.summary?.url,
    findings,
    sameIdCopies,
    canonicalOf: canonicalResolver(findings),
  };
}

export function readSummaryCommentFromComments(
  surface: Pick<PrSurface, "owner" | "repo" | "prNumber">,
  comments: readonly (PrConversationComment & VerifiedBotAuthor)[],
  botUserId: number,
): { readonly summary: InventorySummaryComment | null; readonly complete: boolean } {
  const summary = comments.findLast(
    (comment) =>
      comment.body.startsWith(REVIEW_SUMMARY_SENTINEL) && isBotAuthor(comment, botUserId),
  );
  if (summary == null) return { summary: null, complete: true };
  return {
    summary: {
      body: summary.body,
      authorLogin: summary.authorLogin,
      authorType: summary.authorType,
      authorUserId: summary.authorUserId ?? summary.userId,
      url: `https://github.com/${surface.owner}/${surface.repo}/pull/${surface.prNumber}#issuecomment-${summary.id}`,
    },
    complete: true,
  };
}

async function readSummaryComment(
  surface: PrSurface,
  botUserId: number,
): Promise<{ readonly summary: InventorySummaryComment | null; readonly complete: boolean }> {
  try {
    const comments = (await surface.listConversationComments()).comments;
    return readSummaryCommentFromComments(surface, comments, botUserId);
  } catch {
    return { summary: null, complete: false };
  }
}

export async function loadFindingInventoryFromThreads(
  surface: PrSurface,
  input: InventoryPathContext & {
    readonly threads: Pick<ListReviewThreadResolutionResult, "status" | "threads">;
    readonly botUserId: number;
    readonly conversationComments?: readonly (PrConversationComment & VerifiedBotAuthor)[];
  },
): Promise<FindingInventory> {
  const summary =
    input.conversationComments == null
      ? await readSummaryComment(surface, input.botUserId)
      : readSummaryCommentFromComments(surface, input.conversationComments, input.botUserId);
  return buildFindingInventory({
    threads: input.threads,
    summary: summary.summary,
    summaryComplete: summary.complete,
    botUserId: input.botUserId,
    renames: input.renames,
    deletedPaths: input.deletedPaths,
  });
}

export async function loadFindingInventory(
  surface: PrSurface,
  context: InventoryPathContext,
): Promise<FindingInventory> {
  const botUserId = context.botUserId ?? surfaceBotUserId(surface) ?? 0;
  const [threads, summary] = await Promise.all([
    surface
      .listInlineReviewThreads()
      .catch(() => ({ status: "unavailable" as const, threads: [] })),
    readSummaryComment(surface, botUserId),
  ]);
  return buildFindingInventory({
    threads,
    summary: summary.summary,
    summaryComplete: summary.complete,
    botUserId,
    ...context,
  });
}

export function unavailableFindingInventory(context: InventoryPathContext): FindingInventory {
  return buildFindingInventory({
    threads: { status: "unavailable", threads: [] },
    summary: null,
    summaryComplete: false,
    botUserId: context.botUserId ?? 0,
    ...context,
  });
}

export async function loadFindingInventoryOrUnavailable(
  surface: PrSurface,
  context: InventoryPathContext,
): Promise<FindingInventory> {
  try {
    return await loadFindingInventory(surface, context);
  } catch (error) {
    logWarn("review_finding_inventory_failed", {
      owner: surface.owner,
      repo: surface.repo,
      pr: surface.prNumber,
      message: errorMessage(error),
    });
    return unavailableFindingInventory(context);
  }
}
