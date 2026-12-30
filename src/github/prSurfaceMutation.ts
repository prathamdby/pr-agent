import crypto from "node:crypto";
import * as v from "valibot";
import type { OperationIntentRow } from "../agentWork/operationIntentRepository.ts";
import {
  currentOperationIntentKey,
  type OperationIntentRecovery,
} from "../agentWork/publishOnce.ts";
import { AppError, isAppError, throwIfAborted } from "../errors/appError.ts";
import { isRecord } from "../util/typeGuards.ts";
import {
  findCommentIdByMarker,
  findPublishedThreadBatch,
  type PrSurface,
  type PrSurfaceMutation,
  type PrSurfaceMutationBoundary,
  type PrSurfaceMutationMethods,
  type ProgressCommentUpsert,
} from "./prSurface.ts";

const postedReplySchema = v.object({ commentId: v.number() });
const progressCommentSchema = v.object({ id: v.number(), updated: v.boolean() });
const checkRefSchema = v.object({ id: v.number(), url: v.nullable(v.string()) });
const publishedBatchSchema = v.object({ reviewId: v.number(), reviewUrl: v.string() });
const pullRequestUpdateSchema = v.object({ prNumber: v.number() });

export function decodePostedReply(value: unknown) {
  v.assert(postedReplySchema, value);
  return value;
}

export function decodeProgressComment(value: unknown) {
  v.assert(progressCommentSchema, value);
  return value;
}

export function decodeCheckRef(value: unknown) {
  v.assert(checkRefSchema, value);
  return value;
}

export function decodePublishedBatch(value: unknown) {
  v.assert(publishedBatchSchema, value);
  return value;
}

export function decodeVoidResult(value: unknown) {
  v.assert(v.void(), value);
}

const PR_SURFACE_WIRE_NAMES = {
  setAcknowledgementReaction: "setAcknowledgementReaction",
  replyAt: "replyAt",
  upsertProgressComment: "upsertProgressComment",
  editComment: "editComment",
  setReviewCommitStatus: "setReviewCommitStatus",
  publishThreadBatch: "publishThreadBatch",
  dismissPullRequestReview: "dismissPullRequestReview",
  resolveInlineReviewThread: "resolveInlineReviewThread",
  unresolveInlineReviewThread: "unresolveInlineReviewThread",
  setLabels: "setLabels",
  startReviewCheck: "startReviewCheck",
  finishReviewCheck: "finishReviewCheck",
  editReviewComment: "editReviewComment",
  updatePullRequest: "publishDescription",
} satisfies Record<keyof PrSurfaceMutationMethods, string>;

const VOID_METHODS = new Set<keyof PrSurfaceMutationMethods>([
  "setAcknowledgementReaction",
  "editComment",
  "setReviewCommitStatus",
  "dismissPullRequestReview",
  "resolveInlineReviewThread",
  "unresolveInlineReviewThread",
  "setLabels",
  "finishReviewCheck",
]);

const OPERATION_INTENT_MARKER_RE = /<!-- pr-agent:operation-intent [a-f0-9]{24} -->/;

export const firstOperationIntentMarker = (text: string): string | undefined =>
  OPERATION_INTENT_MARKER_RE.exec(text)?.[0];

export function prSurfaceWireName(method: keyof PrSurfaceMutationMethods): string {
  return PR_SURFACE_WIRE_NAMES[method];
}

export function isPrSurfaceMutationMethod(
  property: unknown,
): property is keyof PrSurfaceMutationMethods {
  return typeof property === "string" && Object.hasOwn(PR_SURFACE_WIRE_NAMES, property);
}

export function decodePrSurfaceMutationResult(
  method: keyof PrSurfaceMutationMethods,
  value: unknown,
): unknown {
  switch (method) {
    case "replyAt":
      return decodePostedReply(value);
    case "upsertProgressComment":
      return decodeProgressComment(value);
    case "startReviewCheck":
      return decodeCheckRef(value);
    case "publishThreadBatch":
      return decodePublishedBatch(value);
    case "updatePullRequest":
      v.assert(pullRequestUpdateSchema, value);
      return value;
    case "editReviewComment":
      v.assert(v.boolean(), value);
      return value;
    case "dismissPullRequestReview":
    case "editComment":
    case "finishReviewCheck":
    case "resolveInlineReviewThread":
    case "unresolveInlineReviewThread":
    case "setAcknowledgementReaction":
    case "setLabels":
    case "setReviewCommitStatus":
      decodeVoidResult(value);
      return undefined;
  }
  throw new Error(`Unhandled mutation method: ${String(method satisfies never)}`);
}

function canonicalJson(
  value: unknown,
  ancestors: ReadonlyMap<object, string> = new Map(),
  path = "$",
): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "undefined":
      return "undefined";
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (Number.isNaN(value)) return "number:NaN";
      if (value === Infinity) return "number:Infinity";
      if (value === -Infinity) return "number:-Infinity";
      if (Object.is(value, -0)) return "number:-0";
      return `number:${String(value)}`;
    case "bigint":
      return `bigint:${value.toString()}`;
    case "symbol":
      return `symbol:${value.description ?? ""}`;
    case "function":
      return `function:${value.name}`;
    case "object":
      break;
  }

  const previousPath = ancestors.get(value);
  if (previousPath != null) return `circular:${previousPath}`;
  const nextAncestors = new Map(ancestors);
  nextAncestors.set(value, path);

  if (value instanceof Date) return `date:${value.toISOString()}`;
  if (Array.isArray(value)) {
    return `[${value
      .map((item, index) => canonicalJson(item, nextAncestors, `${path}[${index}]`))
      .join(",")}]`;
  }
  if (value instanceof Map) {
    const entries = [...value.entries()]
      .map(
        ([k, entry]) =>
          [canonicalJson(k, nextAncestors), canonicalJson(entry, nextAncestors)] as const,
      )
      .toSorted(([left], [right]) => left.localeCompare(right));
    return `map:{${entries.map(([k, entry]) => `${k}:${entry}`).join(",")}}`;
  }
  if (value instanceof Set) {
    return `set:[${[...value]
      .map((entry) => canonicalJson(entry, nextAncestors))
      .toSorted()
      .join(",")}]`;
  }
  return `{${Object.keys(value)
    .toSorted()
    .map(
      (k) =>
        `${JSON.stringify(k)}:${canonicalJson(Reflect.get(value, k), nextAncestors, `${path}.${k}`)}`,
    )
    .join(",")}}`;
}

const strField = (d: Record<string, unknown>, k: string) =>
  typeof d[k] === "string" ? d[k] : undefined;
const numField = (d: Record<string, unknown>, k: string) =>
  typeof d[k] === "number" ? d[k] : undefined;

export function extractPrSurfaceRecoverDetail(
  method: keyof PrSurfaceMutationMethods,
  args: readonly unknown[],
): Record<string, unknown> {
  const markerOf = (input: unknown) =>
    firstOperationIntentMarker(typeof input === "string" ? input : "");
  switch (method) {
    case "replyAt": {
      const target = args[0];
      const kind =
        isRecord(target) &&
        (target.kind === "prConversation" || target.kind === "inlineReviewThread")
          ? target.kind
          : undefined;
      const marker = markerOf(args[1]);
      return {
        ...(kind != null ? { replyTargetKind: kind } : {}),
        ...(kind === "inlineReviewThread" &&
        isRecord(target) &&
        typeof target.inReplyToCommentId === "number"
          ? { inReplyToId: target.inReplyToCommentId }
          : {}),
        ...(marker != null ? { operationMarker: marker } : {}),
      };
    }
    case "upsertProgressComment": {
      const marker = markerOf(args[0]);
      const sentinel = typeof args[1] === "string" ? args[1] : undefined;
      const knownExistingId =
        isRecord(args[2]) && typeof args[2].id === "number" ? args[2].id : undefined;
      return {
        ...(sentinel != null ? { sentinel } : {}),
        ...(marker != null ? { operationMarker: marker } : {}),
        ...(knownExistingId != null ? { knownExistingId } : {}),
      };
    }
    case "editComment":
    case "editReviewComment": {
      const marker = markerOf(args[1]);
      return {
        ...(typeof args[0] === "number" ? { commentId: args[0] } : {}),
        ...(marker != null ? { operationMarker: marker } : {}),
      };
    }
    case "publishThreadBatch": {
      const review = args[0];
      if (!isRecord(review) || typeof review.body !== "string") return {};
      const marker = firstOperationIntentMarker(review.body);
      return {
        ...(typeof review.commitId === "string" ? { commitId: review.commitId } : {}),
        ...(marker != null ? { operationMarker: marker } : {}),
      };
    }
    case "updatePullRequest":
      return typeof args[1] === "string" ? { operationMarker: args[1] } : {};
    case "startReviewCheck":
      return {
        ...(typeof args[0] === "string" ? { headSha: args[0] } : {}),
        ...(typeof args[1] === "string" ? { externalId: args[1] } : {}),
      };
    case "resolveInlineReviewThread":
    case "unresolveInlineReviewThread":
      return typeof args[0] === "string" ? { threadId: args[0] } : {};
    case "dismissPullRequestReview":
      return isRecord(args[0]) && typeof args[0].reviewId === "number"
        ? { reviewId: args[0].reviewId }
        : {};
    case "finishReviewCheck":
    case "setAcknowledgementReaction":
    case "setLabels":
    case "setReviewCommitStatus":
      return {};
  }
  throw new Error(`Unhandled mutation method: ${String(method satisfies never)}`);
}

function throwTruncatedRecoveryScan(surfaceKind: string): never {
  throw new AppError({
    domain: "github",
    kind: "recovery_scan_truncated",
    message: `GitHub ${surfaceKind} listing was truncated before locating the operation intent marker`,
  });
}

export async function recoverMarkedConversationReply(
  surface: PrSurface,
  marker: string,
  botLogin: string,
): Promise<OperationIntentRecovery<{ readonly commentId: number }>> {
  const page = await surface.listConversationComments();
  const commentId = findCommentIdByMarker(page.comments, marker, (c) => c.authorLogin === botLogin);
  if (commentId == null) {
    if (page.truncated) throwTruncatedRecoveryScan("conversation comments");
    return { kind: "absent" };
  }
  return { kind: "reconciled", value: { commentId } };
}

export async function recoverMarkedProgressComment(
  surface: PrSurface,
  params: {
    readonly operationMarker: string | undefined;
    readonly sentinel?: string;
    readonly knownExistingId?: number;
  },
): Promise<OperationIntentRecovery<ProgressCommentUpsert>> {
  if (params.operationMarker == null) return { kind: "absent" };
  const botLogin = await surface.getBotLogin();
  const page = await surface.listConversationComments();
  const commentId = findCommentIdByMarker(
    page.comments,
    params.operationMarker,
    (c) =>
      c.authorLogin === botLogin && (params.sentinel == null || c.body.includes(params.sentinel)),
  );
  if (commentId == null) {
    if (page.truncated) throwTruncatedRecoveryScan("conversation comments");
    return { kind: "absent" };
  }
  return {
    kind: "reconciled",
    value: { id: commentId, updated: params.knownExistingId === commentId },
  };
}

export async function recoverPrSurfaceMutation(
  surface: PrSurface,
  intent: OperationIntentRow,
): Promise<OperationIntentRecovery<unknown>> {
  const wireName = intent.detail.surfaceMethod;
  const method = (Object.entries(PR_SURFACE_WIRE_NAMES).find(([, w]) => w === wireName)?.[0] ??
    undefined) as keyof PrSurfaceMutationMethods | undefined;
  if (method == null) return { kind: "absent" };
  const detail = intent.detail;
  const marker = strField(detail, "operationMarker");

  switch (method) {
    case "replyAt": {
      if (marker == null) return { kind: "absent" };
      const botLogin = await surface.getBotLogin();
      if (strField(detail, "replyTargetKind") === "inlineReviewThread") {
        const inReplyToId = numField(detail, "inReplyToId");
        const page = await surface.listReviewComments();
        const commentId = findCommentIdByMarker(
          page.comments,
          marker,
          (c) =>
            c.authorLogin === botLogin && (inReplyToId == null || c.inReplyToId === inReplyToId),
        );
        if (commentId == null) {
          if (page.truncated) throwTruncatedRecoveryScan("review comments");
          return { kind: "absent" };
        }
        return { kind: "reconciled", value: { commentId } };
      }
      return recoverMarkedConversationReply(surface, marker, botLogin);
    }
    case "upsertProgressComment":
      return recoverMarkedProgressComment(surface, {
        operationMarker: marker,
        sentinel: strField(detail, "sentinel"),
        knownExistingId: numField(detail, "knownExistingId"),
      });
    case "editComment":
    case "editReviewComment": {
      if (marker == null) return { kind: "absent" };
      const botLogin = await surface.getBotLogin();
      const commentId = numField(detail, "commentId");
      const page =
        method === "editReviewComment"
          ? await surface.listReviewComments()
          : await surface.listConversationComments();
      const foundId = findCommentIdByMarker(
        page.comments,
        marker,
        (c) => c.authorLogin === botLogin && (commentId == null || c.id === commentId),
      );
      if (foundId == null) {
        if (page.truncated) {
          throwTruncatedRecoveryScan(
            method === "editReviewComment" ? "review comments" : "conversation comments",
          );
        }
        return { kind: "absent" };
      }
      return { kind: "reconciled", value: method === "editReviewComment" ? true : undefined };
    }
    case "publishThreadBatch": {
      if (marker == null) return { kind: "absent" };
      const found = await findPublishedThreadBatch(surface, marker, strField(detail, "commitId"));
      return found == null ? { kind: "absent" } : { kind: "reconciled", value: found };
    }
    case "updatePullRequest": {
      if (marker == null) return { kind: "absent" };
      const { pullRequest } = await surface.getHead();
      return pullRequest.body?.includes(marker)
        ? { kind: "reconciled", value: { prNumber: surface.prNumber, bodyUpdated: true } }
        : { kind: "absent" };
    }
    case "startReviewCheck": {
      const headSha = strField(detail, "headSha");
      const externalId = strField(detail, "externalId");
      if (headSha == null || externalId == null) return { kind: "absent" };
      const found = await surface.findReviewCheck(headSha, externalId);
      return found == null ? { kind: "absent" } : { kind: "reconciled", value: found };
    }
    case "resolveInlineReviewThread": {
      const threadId = strField(detail, "threadId");
      if (threadId == null) return { kind: "absent" };
      const threads = await surface.listInlineReviewThreads();
      return [...threads.byRootCommentId.values()].some(
        (t) => t.threadNodeId === threadId && t.isResolved,
      )
        ? { kind: "reconciled", value: undefined }
        : { kind: "absent" };
    }
    case "unresolveInlineReviewThread": {
      const threadId = strField(detail, "threadId");
      if (threadId == null) return { kind: "absent" };
      const threads = await surface.listInlineReviewThreads();
      return [...threads.byRootCommentId.values()].some(
        (t) => t.threadNodeId === threadId && !t.isResolved,
      )
        ? { kind: "reconciled", value: undefined }
        : { kind: "absent" };
    }
    case "dismissPullRequestReview": {
      const reviewId = numField(detail, "reviewId");
      if (reviewId == null) return { kind: "absent" };
      return (await surface.listPullRequestReviews()).some(
        (r) => r.id === reviewId && r.state === "DISMISSED",
      )
        ? { kind: "reconciled", value: undefined }
        : { kind: "absent" };
    }
    case "finishReviewCheck":
    case "setAcknowledgementReaction":
    case "setLabels":
    case "setReviewCommitStatus":
      return { kind: "absent" };
  }
  throw new Error(`Unhandled mutation method: ${String(method satisfies never)}`);
}

const wrappedSurfaces = new WeakMap<
  PrSurface,
  { readonly boundary: PrSurfaceMutationBoundary; readonly surface: PrSurface }
>();

export function withPrSurfaceMutationBoundary(
  surface: PrSurface,
  boundary: PrSurfaceMutationBoundary,
): PrSurface {
  const cached = wrappedSurfaces.get(surface);
  if (cached?.boundary === boundary) return cached.surface;

  const run = (
    method: keyof PrSurfaceMutationMethods,
    input: unknown,
    mutate: () => Promise<unknown>,
  ): Promise<unknown> => {
    throwIfAborted(boundary.signal, { message: "PR-surface mutation aborted" });
    const hash = crypto.createHash("sha256").update(canonicalJson(input)).digest("hex");
    const wireName = prSurfaceWireName(method);
    const parentKey = currentOperationIntentKey();
    const selected: PrSurfaceMutation = {
      operationKey:
        parentKey != null
          ? `${parentKey}:surface:${wireName}:${hash}`
          : `pr-surface:${wireName}:${hash}`,
      mutationKind: `github.pr_surface.${wireName}`,
      detail: {
        surfaceMethod: wireName,
        inputHash: hash,
        ...(parentKey != null ? { parentOperationKey: parentKey } : {}),
        ...extractPrSurfaceRecoverDetail(method, Array.isArray(input) ? input : []),
      },
      recover: (intent) => recoverPrSurfaceMutation(surface, intent),
      decodeResult: (value) => decodePrSurfaceMutationResult(method, value),
      ...(VOID_METHODS.has(method) ? { allowsUndefinedResult: true } : {}),
    };
    return boundary
      .run(selected, async () => {
        let githubCallStarted = false;
        try {
          throwIfAborted(boundary.signal, { message: "PR-surface mutation aborted" });
          await boundary.confirmLeaseHeld();
          githubCallStarted = true;
          return await mutate();
        } catch (error) {
          if (
            !githubCallStarted &&
            isAppError(error) &&
            error.code === "agent_work.pr_actor_lease_lost"
          ) {
            throw new AppError({
              domain: "agent_work",
              kind: "pr_actor_lease_lost",
              message: error.message,
              context: { ...error.context, mutationAccepted: false },
              cause: error,
            });
          }
          throw error;
        }
      })
      .then(selected.decodeResult);
  };

  const wrapped = new Proxy(surface, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (!isPrSurfaceMutationMethod(property) || typeof value !== "function") return value;
      return async (...args: unknown[]) =>
        run(property, args, () => Promise.resolve(Reflect.apply(value, target, args)));
    },
  });
  const entry = { boundary, surface: wrapped };
  wrappedSurfaces.set(surface, entry);
  wrappedSurfaces.set(wrapped, entry);
  return wrapped;
}
