import crypto from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { PgBoss } from "pg-boss";
import { captureEvent, type CaptureEventInput } from "../../analytics/index.ts";
import {
  captureCiStateChanged,
  captureWorkTerminal,
  installationDistinctId,
} from "../../analytics/workCompleted.ts";
import type { ReviewAuthorTrust } from "../../commands/parseCommand.ts";
import { inTransaction } from "../../db/postgres.ts";
import { errorCode, errorMessage } from "../../errors/appError.ts";
import { logWarn, recordEvent, type RequestLogger, type WideEventLevel } from "../../evlog.ts";
import type { CiCheckFact } from "../../review/ci.ts";
import {
  DEFERRED_HEAD_SHA,
  IGNORED_REVIEW_APPROVAL_MAINTAINER_REQUIRED,
  IGNORED_REVIEW_APPROVAL_NOT_AWAITING,
  REVIEW_APPROVED,
  REVIEW_CANCELLED_PR_CLOSED,
  REVIEW_QUEUE,
  VERIFICATION_AUTO_REPLY_MAX_PER_WINDOW,
  VERIFICATION_AUTO_REPLY_WINDOW_MINUTES,
  reviewCancelAttributionForClosedPr,
  type Config,
  type Features,
} from "../../settings/index.ts";
import { resolveAskQuotaConfig, type AskQuotaConfig } from "../askQuota.ts";
import {
  applyPrHeadCiFact,
  headCiNeedsSeed,
  isHeadCiSeedPullRequest,
  loadPrHeadCiState,
  requestHeadCiProjection,
  shouldSeedHeadCiFromPullRequest,
} from "../prHeadCiState.ts";
import {
  prResourceKey,
  type AckJobData,
  type AckTarget,
  type JobCorrelation,
  type PrRef,
  type VerificationTriggerKind,
  type WebhookHeaders,
} from "../types.ts";
import { applySlashCommandIntake, type SlashCommandInput } from "./slashIntake.ts";
import {
  acquireAutoWorkIntakeLock,
  approveAwaiting,
  cancelActiveReviews,
  cancelActiveTriage,
  coalesceQueuedVerificationWorkItem,
  countRecentAutoReplyVerifications,
  createDescriptionWorkItem,
  createReviewWorkItem,
  createVerificationWorkItem,
  enqueueAck,
  enqueueLeasedWorkItem,
  fetchActiveVerificationWorkItem,
  findAwaitingForHead,
  insertAwaitingApproval,
  jobCorrelation,
  loadAwaitingApproval,
  loadReviewLifecycle,
  moveAwaitingHead,
  recordReviewLifecycleObservation,
  replaceAutoWorkItem,
  reviewLifecycleObservationAccepted,
  reviewPushAdmitted,
  supersedeActiveAutoWork,
  withdrawAwaiting,
  type AutoWorkLifecycleChange,
  type ReviewLifecycleObservation,
} from "./workItemRepository.ts";

export type AutomatedPullRequestIntakeOpts = {
  readonly authorTrust?: ReviewAuthorTrust;
  readonly pushBeforeSha?: string;
  readonly merged?: boolean;
  readonly lifecycle?: ReviewLifecycleObservation;
};

export type ReviewApprovalSignal =
  | { readonly kind: "pull_request_review"; readonly ref: PrRef }
  | {
      readonly kind: "workflow_run";
      readonly installationId: number;
      readonly owner: string;
      readonly repo: string;
      readonly headSha: string;
      readonly prNumbers: readonly number[];
    };

export type CiStateFactInput = {
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly headSha: string;
  readonly fact: CiCheckFact;
};

export type DeferredIntakeEvent = {
  readonly name: string;
  readonly fields?: Record<string, unknown>;
  readonly level?: WideEventLevel;
};

export type IntakeCommand =
  | { readonly kind: "ignored"; readonly headers: WebhookHeaders; readonly decision: string }
  | {
      readonly kind: "pull_request";
      readonly headers: WebhookHeaders;
      readonly ref: PrRef;
      readonly action: string;
      readonly opts?: AutomatedPullRequestIntakeOpts;
    }
  | {
      readonly kind: "review_approved";
      readonly headers: WebhookHeaders;
      readonly signal: ReviewApprovalSignal;
    }
  | {
      readonly kind: "ci_refresh";
      readonly headers: WebhookHeaders;
      readonly data: {
        readonly installationId: number;
        readonly owner: string;
        readonly repo: string;
        readonly headSha: string;
        readonly prNumbers: readonly number[];
      };
    }
  | { readonly kind: "ci_state"; readonly headers: WebhookHeaders; readonly data: CiStateFactInput }
  | { readonly kind: "slash"; readonly input: SlashCommandInput }
  | {
      readonly kind: "verification_reply";
      readonly headers: WebhookHeaders;
      readonly installationId: number;
      readonly owner: string;
      readonly repo: string;
      readonly prNumber: number;
      readonly repositorySizeKb?: number;
      readonly triggerKind?: Extract<
        VerificationTriggerKind,
        "thread_reply" | "thread_resolved" | "thread_unresolved"
      >;
      readonly targetThreadCommentId?: number;
    };

type EventRecord =
  | { readonly id: string; readonly duplicate: false; readonly dedupeKey: string }
  | { readonly id?: undefined; readonly duplicate: true; readonly dedupeKey: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class DeliveryTx {
  readonly events: DeferredIntakeEvent[] = [];
  readonly afterCommit: Array<() => void> = [];
  readonly lifecycleEvents: CaptureEventInput[] = [];
  readonly client: PoolClient;
  readonly headers: WebhookHeaders;
  constructor(client: PoolClient, headers: WebhookHeaders) {
    this.client = client;
    this.headers = headers;
  }
  deferWorkLifecycle(
    ref: PrRef,
    changes: readonly (Omit<AutoWorkLifecycleChange, "lifecycleStatus"> & {
      readonly lifecycleStatus: AutoWorkLifecycleChange["lifecycleStatus"] | "cancelled";
    })[],
    reason: "auto_replacement" | "review_force" | "slash_cancel" | "pr_closed" | "pr_merged",
    correlation: JobCorrelation,
  ) {
    for (const change of changes) {
      if (change.lifecycleStatus !== "cancel_requested") {
        const outcome = change.lifecycleStatus;
        this.afterCommit.push(() => {
          captureWorkTerminal({
            workItemId: change.id,
            installationId: ref.installationId,
            owner: ref.owner,
            repo: ref.repo,
            prNumber: ref.prNumber,
            headSha: change.headSha,
            workType: change.workType,
            outcome,
            reason,
            source: "intake",
          });
        });
        continue;
      }
      this.lifecycleEvents.push({
        distinctId: installationDistinctId(ref.installationId),
        event: "work lifecycle",
        properties: {
          work_item_id: change.id,
          installation_id: ref.installationId,
          owner: ref.owner,
          repo: ref.repo,
          pr_number: ref.prNumber,
          head_sha: change.headSha,
          work_type: change.workType,
          lifecycle_status: change.lifecycleStatus,
          reason,
          source: "intake",
          trigger_source: change.source,
          webhook_event_id: correlation.webhookEventId,
          delivery_id: correlation.delivery,
        },
      });
    }
  }
  async insert(decision: string): Promise<EventRecord> {
    const id = crypto.randomUUID();
    const bodySha256 = crypto.createHash("sha256").update(this.headers.rawBody).digest("hex");
    const dedupeKey = this.headers.delivery
      ? `delivery:${this.headers.delivery}`
      : `body:${bodySha256}`;
    const bodyDedupeKey = `body:${bodySha256}`;
    const recordDup = (key: string, reason: "delivery_key" | "body_key" | "body_replay") =>
      this.client.query(
        `INSERT INTO webhook_delivery_duplicates
           (id, delivery_id, event_name, body_sha256, dedupe_key, dedupe_reason)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, this.headers.delivery ?? null, this.headers.event ?? "", bodySha256, key, reason],
      );
    const ins = await this.client.query<{ id: string }>(
      `INSERT INTO webhook_events (id, dedupe_key, delivery_id, event_name, body_sha256, processing_decision, processed_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
      [
        id,
        dedupeKey,
        this.headers.delivery ?? null,
        this.headers.event ?? "",
        bodySha256,
        decision,
      ],
    );
    const insertedId = ins.rows[0]?.id;
    if (!insertedId) {
      await recordDup(dedupeKey, this.headers.delivery ? "delivery_key" : "body_key");
      this.events.push({
        name: "deduped_delivery",
        fields: { dedupeKey, event: this.headers.event },
      });
      return { duplicate: true, dedupeKey };
    }
    const replay = await this.client.query<{ body_sha256: string }>(
      `INSERT INTO webhook_event_replays (body_sha256, webhook_event_id)
       VALUES ($1, $2) ON CONFLICT (body_sha256) DO NOTHING RETURNING body_sha256`,
      [bodySha256, insertedId],
    );
    if (!replay.rows[0]?.body_sha256) {
      await this.client.query("DELETE FROM webhook_events WHERE id = $1", [insertedId]);
      await recordDup(bodyDedupeKey, "body_replay");
      this.events.push({
        name: "deduped_delivery",
        fields: { dedupeKey: bodyDedupeKey, event: this.headers.event },
      });
      return { duplicate: true, dedupeKey: bodyDedupeKey };
    }
    return { id: insertedId, duplicate: false, dedupeKey };
  }
  async withReviewIntake<T>(
    resourceKey: string,
    apply: (lifecycle: Awaited<ReturnType<typeof loadReviewLifecycle>>) => Promise<T>,
  ): Promise<T> {
    await acquireAutoWorkIntakeLock(this.client, { kind: "review", resourceKey });
    return apply(await loadReviewLifecycle(this.client, resourceKey));
  }
}

async function dispatchAutoWork(
  boss: PgBoss,
  tx: DeliveryTx,
  kind: "review" | "description" | "verification",
  ref: PrRef,
  resourceKey: string,
  correlation: JobCorrelation,
  createWorkItem: () => Promise<string>,
  options?: {
    readonly onlyIfActive?: boolean;
    readonly reviewProgressHeadSha?: string;
    readonly emitCancelEvent?: boolean;
  },
): Promise<DeferredIntakeEvent[]> {
  const replaced = await replaceAutoWorkItem({
    client: tx.client,
    target: { kind, resourceKey },
    createWorkItem,
    onlyIfActive: options?.onlyIfActive,
  });
  tx.deferWorkLifecycle(ref, replaced.lifecycleChanges, "auto_replacement", correlation);
  if (!replaced.workItemId) return [];
  if (kind === "review") {
    await enqueueAck(boss, tx.client, {
      kind: "ack",
      workItemId: replaced.workItemId,
      installationId: ref.installationId,
      owner: ref.owner,
      repo: ref.repo,
      prNumber: ref.prNumber,
      targets: [{ kind: "pr", prNumber: ref.prNumber }],
      progress: {
        lens: "review",
        headSha: options?.reviewProgressHeadSha ?? ref.headSha,
        source: "auto",
      },
      ...correlation,
    });
  }
  await enqueueLeasedWorkItem(boss, tx.client, kind, ref, replaced.workItemId, correlation);
  const events: DeferredIntakeEvent[] = [];
  if (options?.emitCancelEvent && replaced.supersededIds.length > 0) {
    events.push({
      name: "agent_work_cancel_requested",
      fields: {
        type: kind,
        source: "auto",
        workItemId: replaced.supersededIds[0],
        resourceKey,
        cancelledCount: replaced.supersededIds.length,
        cancelledIds: replaced.supersededIds,
        ...correlation,
      },
    });
  }
  events.push({
    name: "agent_work_enqueued",
    fields: {
      type: kind,
      source: "auto",
      workItemId: replaced.workItemId,
      resourceKey,
      ...correlation,
    },
  });
  return events;
}

async function applyEveryPushSupersede(
  boss: PgBoss,
  tx: DeliveryTx,
  ref: PrRef,
  resourceKey: string,
  correlation: JobCorrelation,
  eventId: string,
): Promise<DeferredIntakeEvent[]> {
  const client = tx.client;
  const insertAutoReview = () =>
    dispatchAutoWork(
      boss,
      tx,
      "review",
      ref,
      resourceKey,
      correlation,
      () =>
        createReviewWorkItem(client, {
          webhookEventId: eventId,
          ref: { ...ref, headSha: DEFERRED_HEAD_SHA },
          source: "auto",
          ackTargets: [{ kind: "pr", prNumber: ref.prNumber }],
        }),
      { reviewProgressHeadSha: DEFERRED_HEAD_SHA, emitCancelEvent: true },
    );

  const lockSlash = () =>
    client.query<{
      id: string;
      status: "queued" | "running";
      has_follow_up: boolean;
      follow_up_id: string | null;
    }>(
      `SELECT id, status, (payload ? 'pushFollowUp') AS has_follow_up,
              payload->'pushFollowUp'->>'replacementWorkItemId' AS follow_up_id
         FROM agent_work_items
        WHERE resource_key = $1 AND source = 'slash' AND type = 'review'
          AND review_lens = 'review' AND status IN ('queued', 'running')
        FOR UPDATE`,
      [resourceKey],
    );

  const slashRows = (await lockSlash()).rows;
  if (slashRows.length === 0) return insertAutoReview();

  const followUpIds = [
    ...new Set(
      slashRows.flatMap((r) =>
        r.follow_up_id && UUID_RE.test(r.follow_up_id) ? [r.follow_up_id] : [],
      ),
    ),
  ];
  const liveFollowUpIds =
    followUpIds.length === 0
      ? []
      : (
          await client.query<{ id: string }>(
            `SELECT ids.id FROM unnest($1::uuid[]) AS ids(id)
              WHERE EXISTS (
                SELECT 1 FROM pgboss.job j
                 WHERE j.name = $2 AND j.state IN ('created', 'active', 'retry')
                   AND (j.id = ids.id OR j.singleton_key = ids.id::text
                        OR j.data @> jsonb_build_object('workItemId', ids.id::text))
              )`,
            [followUpIds, REVIEW_QUEUE],
          )
        ).rows.map((r) => r.id);

  const superseded = await supersedeActiveAutoWork(
    client,
    { kind: "review", resourceKey },
    { preserveQueuedIds: liveFollowUpIds },
  );
  tx.deferWorkLifecycle(ref, superseded.lifecycleChanges, "auto_replacement", correlation);
  const events: DeferredIntakeEvent[] =
    superseded.supersededIds.length > 0
      ? [
          {
            name: "agent_work_cancel_requested",
            fields: {
              type: "review",
              source: "auto",
              workItemId: superseded.supersededIds[0],
              resourceKey,
              cancelledCount: superseded.supersededIds.length,
              cancelledIds: superseded.supersededIds,
              ...correlation,
            },
          },
        ]
      : [];

  const runningIds = slashRows
    .filter((r) => r.status === "running" && !r.has_follow_up)
    .map((r) => r.id);
  if (runningIds.length === 0) {
    if (followUpIds.length === 0) return events;
    if (liveFollowUpIds.length > 0) {
      const queued = await client.query(
        "SELECT id FROM agent_work_items WHERE id = ANY($1::uuid[]) AND status = 'queued'",
        [liveFollowUpIds],
      );
      if ((queued.rowCount ?? 0) > 0) return events;
    }
    return [...events, ...(await insertAutoReview())];
  }

  const stamped = await client.query(
    `UPDATE agent_work_items SET payload = payload || $2::jsonb, updated_at = now()
      WHERE id = ANY($1::uuid[]) AND status = 'running' AND NOT (payload ? 'pushFollowUp')`,
    [runningIds, JSON.stringify({ pushFollowUp: { webhookEventId: eventId } })],
  );
  if ((stamped.rowCount ?? 0) > 0 || (await lockSlash()).rows.length > 0) return events;
  const finished = await client.query<{ status: string }>(
    "SELECT status FROM agent_work_items WHERE id = ANY($1::uuid[])",
    [runningIds],
  );
  return finished.rows.some((r) => r.status === "completed")
    ? [...events, ...(await insertAutoReview())]
    : events;
}

async function applyCloseCancel(
  boss: PgBoss,
  tx: DeliveryTx,
  headers: WebhookHeaders,
  ref: PrRef,
  observation: ReviewLifecycleObservation,
): Promise<DeferredIntakeEvent[]> {
  const client = tx.client;
  const resourceKey = prResourceKey(ref.owner, ref.repo, ref.prNumber);
  const accepts = await tx.withReviewIntake(resourceKey, () =>
    reviewLifecycleObservationAccepted(client, resourceKey, observation),
  );
  const event = await tx.insert(
    accepts ? REVIEW_CANCELLED_PR_CLOSED : "ignored_stale_pr_lifecycle",
  );
  if (event.duplicate) return [];
  const correlation = jobCorrelation(event.id, headers);
  if (!accepts) {
    return [
      {
        name: "ignored_stale_pr_lifecycle",
        fields: { resourceKey, state: observation.state, ...correlation },
      },
    ];
  }
  if (!(await recordReviewLifecycleObservation(client, resourceKey, observation, event.id))) {
    throw new Error("Locked lifecycle observation changed during delivery");
  }
  const attribution = reviewCancelAttributionForClosedPr(observation.state === "merged");
  if (await withdrawAwaiting(client, resourceKey)) {
    await enqueueAck(boss, client, {
      kind: "ack",
      installationId: ref.installationId,
      owner: ref.owner,
      repo: ref.repo,
      prNumber: ref.prNumber,
      targets: [],
      closedApproval: attribution,
      ...correlation,
    });
  }
  const cancelledReviews = await cancelActiveReviews(client, resourceKey, attribution);
  const cancelledTriage = await cancelActiveTriage(client, resourceKey, attribution, ref.prNumber);
  tx.deferWorkLifecycle(
    ref,
    [
      ...cancelledReviews.map((r) => ({
        ...r,
        workType: "review" as const,
        lifecycleStatus: "cancelled" as const,
      })),
      ...cancelledTriage.map((r) => ({
        ...r,
        workType: "triage" as const,
        lifecycleStatus: "cancelled" as const,
      })),
    ],
    observation.state === "merged" ? "pr_merged" : "pr_closed",
    correlation,
  );
  const reviewIds = cancelledReviews.map((r) => r.id);
  const triageIds = cancelledTriage.map((r) => r.id);
  if (cancelledReviews[0] || cancelledTriage[0]) {
    const ackData: AckJobData = {
      kind: "ack",
      installationId: ref.installationId,
      owner: ref.owner,
      repo: ref.repo,
      prNumber: ref.prNumber,
      targets: [],
      ...(cancelledReviews[0]
        ? {
            cancelProgress: {
              workItemId: cancelledReviews[0].id,
              cancelledWorkItemIds: reviewIds,
              attribution,
            },
          }
        : {}),
      ...(cancelledTriage[0]
        ? {
            cancelTriage: {
              workItemId: cancelledTriage[0].id,
              cancelledWorkItemIds: triageIds,
              attribution,
              targets: cancelledTriage[0].ackTargets,
              replyTarget: cancelledTriage[0].replyTarget,
            },
          }
        : {}),
      ...correlation,
    };
    await enqueueAck(boss, client, ackData);
  }
  return [
    {
      name: REVIEW_CANCELLED_PR_CLOSED,
      fields: {
        resourceKey,
        cancelledCount: reviewIds.length + triageIds.length,
        cancelledIds: [...reviewIds, ...triageIds],
        cancelledReviewCount: reviewIds.length,
        cancelledTriageCount: triageIds.length,
        cancelledTriageIds: triageIds,
        prMerged: attribution.kind === "merged",
        ...correlation,
      },
    },
  ];
}

async function applyPullRequest(
  boss: PgBoss,
  tx: DeliveryTx,
  command: Extract<IntakeCommand, { kind: "pull_request" }>,
  features: Features,
): Promise<DeferredIntakeEvent[]> {
  const { headers, ref, action, opts } = command;
  const client = tx.client;
  const resourceKey = prResourceKey(ref.owner, ref.repo, ref.prNumber);
  const enqueueCi = async (correlation: JobCorrelation): Promise<DeferredIntakeEvent> => ({
    name: "ci_projection_enqueued",
    fields: {
      owner: ref.owner,
      repo: ref.repo,
      headSha: ref.headSha,
      result: await requestHeadCiProjection(
        boss,
        {
          installationId: ref.installationId,
          owner: ref.owner,
          repo: ref.repo,
          headSha: ref.headSha,
          ...correlation,
        },
        { kind: "intake", client },
      ),
    },
  });

  if (action === "closed") {
    if (!opts?.lifecycle)
      throw new Error("Close and reopen require a validated lifecycle observation");
    return applyCloseCancel(boss, tx, headers, ref, opts.lifecycle);
  }

  let reopenAccepted: boolean | undefined;
  if (action === "reopened") {
    if (!opts?.lifecycle)
      throw new Error("Close and reopen require a validated lifecycle observation");
    const observation = opts.lifecycle;
    reopenAccepted = await tx.withReviewIntake(resourceKey, () =>
      reviewLifecycleObservationAccepted(client, resourceKey, observation),
    );
  }

  const authorTrust: ReviewAuthorTrust = opts?.authorTrust ?? "awaiting_maintainer_approval";
  let reviewAdmission:
    | { readonly kind: "review" }
    | { readonly kind: "await"; readonly workflowStartAdmits: boolean }
    | undefined;
  let kinds: ("reviewSupersede" | "reviewTrackAwaitingHead" | "description" | "verification")[] =
    [];
  if (action === "opened") {
    if (features.review === "auto") reviewAdmission = { kind: "review" };
    else if (features.review === "approval") {
      reviewAdmission =
        authorTrust === "trusted"
          ? { kind: "review" }
          : { kind: "await", workflowStartAdmits: authorTrust === "awaiting_approval" };
    }
    if (features.describe === "auto") kinds.push("description");
  } else if (action === "synchronize") {
    if (features.review !== "manual") {
      kinds.push("reviewSupersede");
      if (features.review === "approval") kinds.push("reviewTrackAwaitingHead");
    }
    if (features.verification === "auto") kinds.push("verification");
  }

  if (kinds.length === 0 && !reviewAdmission) {
    const seed =
      isHeadCiSeedPullRequest(action, ref.headSha) &&
      headCiNeedsSeed(await loadPrHeadCiState(client, ref.owner, ref.repo, ref.headSha));
    const lifecycleDecision = reopenAccepted
      ? "pr_review_lifecycle_applied"
      : "ignored_stale_pr_lifecycle";
    const event = await tx.insert(
      seed
        ? "ci_projection_enqueued"
        : reopenAccepted != null
          ? lifecycleDecision
          : `ignored_pull_request_${action}`,
    );
    if (event.duplicate) return [];
    const correlation = jobCorrelation(event.id, headers);
    const events: DeferredIntakeEvent[] = [];
    if (reopenAccepted != null && opts?.lifecycle) {
      if (
        reopenAccepted &&
        !(await recordReviewLifecycleObservation(client, resourceKey, opts.lifecycle, event.id))
      ) {
        throw new Error("Locked lifecycle observation changed during delivery");
      }
      events.push({
        name: lifecycleDecision,
        fields: { resourceKey, state: opts.lifecycle.state, ...correlation },
      });
    }
    if (seed) events.push(await enqueueCi(correlation));
    return events;
  }

  let reviewRefused: "closed" | "merged" | undefined;
  if (reviewAdmission || kinds.some((k) => k.startsWith("review"))) {
    await tx.withReviewIntake(resourceKey, async (lifecycle) => {
      if (lifecycle && lifecycle.state !== "open") {
        reviewRefused = lifecycle.state;
        reviewAdmission = undefined;
        kinds = kinds.filter((k) => !k.startsWith("review"));
      }
    });
  }
  const decision =
    reviewRefused && kinds.length === 0 && !reviewAdmission
      ? `ignored_review_pr_${reviewRefused}`
      : reviewAdmission?.kind === "review"
        ? "automated_review_enqueued"
        : reviewAdmission?.kind === "await"
          ? "review_awaiting_approval"
          : kinds.includes("reviewSupersede")
            ? "automated_review_supersede_requested"
            : "automated_work_enqueued";
  const event = await tx.insert(decision);
  if (event.duplicate) return [];
  const correlation = jobCorrelation(event.id, headers);
  const events: DeferredIntakeEvent[] = [];
  if (reviewRefused) {
    events.push({
      name: "review_intake_refused",
      fields: { resourceKey, reason: reviewRefused, source: "auto", ...correlation },
    });
  }

  const ackTargets: AckTarget[] = [{ kind: "pr", prNumber: ref.prNumber }];
  if (reviewAdmission?.kind === "await") {
    if (await insertAwaitingApproval(client, ref, event.id, reviewAdmission.workflowStartAdmits)) {
      await enqueueAck(boss, client, {
        kind: "ack",
        installationId: ref.installationId,
        owner: ref.owner,
        repo: ref.repo,
        prNumber: ref.prNumber,
        targets: [],
        awaitingApproval: true,
        ...(reviewAdmission.workflowStartAdmits ? {} : { awaitingApprovalMaintainerOnly: true }),
        ...correlation,
      });
      events.push({
        name: "review_awaiting_approval",
        fields: {
          resourceKey,
          workflowStartAdmits: reviewAdmission.workflowStartAdmits,
          ...correlation,
        },
      });
    }
  } else if (reviewAdmission?.kind === "review") {
    events.push(
      ...(await dispatchAutoWork(boss, tx, "review", ref, resourceKey, correlation, () =>
        createReviewWorkItem(client, { webhookEventId: event.id, ref, source: "auto", ackTargets }),
      )),
    );
  }

  if (kinds.includes("reviewTrackAwaitingHead"))
    await moveAwaitingHead(client, resourceKey, ref.headSha);
  if (kinds.includes("reviewSupersede")) {
    const everyPushAdmitted =
      features.reviewCadence === "every_push" &&
      (features.review !== "approval" ||
        ((await loadAwaitingApproval(client, resourceKey)) == null &&
          (await reviewPushAdmitted(client, resourceKey))));
    events.push(
      ...(everyPushAdmitted
        ? await applyEveryPushSupersede(boss, tx, ref, resourceKey, correlation, event.id)
        : await dispatchAutoWork(
            boss,
            tx,
            "review",
            ref,
            resourceKey,
            correlation,
            () =>
              createReviewWorkItem(client, {
                webhookEventId: event.id,
                ref: { ...ref, headSha: DEFERRED_HEAD_SHA },
                source: "auto",
                ackTargets,
              }),
            { onlyIfActive: true, reviewProgressHeadSha: DEFERRED_HEAD_SHA, emitCancelEvent: true },
          )),
    );
  }
  if (kinds.includes("description")) {
    events.push(
      ...(await dispatchAutoWork(boss, tx, "description", ref, resourceKey, correlation, () =>
        createDescriptionWorkItem(client, {
          webhookEventId: event.id,
          ref,
          source: "auto",
          ackTargets,
        }),
      )),
    );
  }
  if (kinds.includes("verification")) {
    events.push(
      ...(await dispatchAutoWork(boss, tx, "verification", ref, resourceKey, correlation, () =>
        createVerificationWorkItem(client, {
          webhookEventId: event.id,
          ref,
          pushBeforeSha: opts?.pushBeforeSha,
          ackTargets,
          triggerKind: "push",
        }),
      )),
    );
  }
  if (
    shouldSeedHeadCiFromPullRequest(
      action,
      ref.headSha,
      await loadPrHeadCiState(client, ref.owner, ref.repo, ref.headSha),
    )
  ) {
    events.push(await enqueueCi(correlation));
  }
  return events;
}

async function applyReviewApproved(
  boss: PgBoss,
  tx: DeliveryTx,
  signal: ReviewApprovalSignal,
): Promise<DeferredIntakeEvent[]> {
  const client = tx.client;
  const targets =
    signal.kind === "pull_request_review"
      ? [signal.ref]
      : [
          ...(await findAwaitingForHead(client, signal.owner, signal.repo, signal.headSha)).map(
            (r) => ({
              owner: r.owner,
              repo: r.repo,
              prNumber: r.pr_number,
              headSha: r.head_sha,
              installationId: signal.installationId,
            }),
          ),
          ...signal.prNumbers.map((prNumber) => ({ ...signal, prNumber })),
        ];
  const refs = new Map(targets.map((r) => [prResourceKey(r.owner, r.repo, r.prNumber), r]));
  const admitted: PrRef[] = [];
  const workflowRefused: string[] = [];
  for (const [resourceKey, ref] of [...refs.entries()].toSorted(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    await tx.withReviewIntake(resourceKey, async (lifecycle) => {
      if (lifecycle && lifecycle.state !== "open") return;
      const awaiting = await loadAwaitingApproval(
        client,
        resourceKey,
        signal.kind === "workflow_run" ? signal.headSha : undefined,
      );
      if (!awaiting) return;
      if (signal.kind === "workflow_run" && !awaiting.workflow_start_admits)
        workflowRefused.push(resourceKey);
      else admitted.push(ref);
    });
  }
  const decision =
    admitted.length > 0
      ? REVIEW_APPROVED
      : workflowRefused.length > 0
        ? IGNORED_REVIEW_APPROVAL_MAINTAINER_REQUIRED
        : IGNORED_REVIEW_APPROVAL_NOT_AWAITING;
  const event = await tx.insert(decision);
  if (event.duplicate) return [];
  const correlation = jobCorrelation(event.id, tx.headers);
  const events: DeferredIntakeEvent[] = workflowRefused.map((resourceKey) => ({
    name: "review_approval_signal_refused",
    fields: { resourceKey, signal: "workflow_run", reason: "maintainer_required", ...correlation },
  }));
  for (const ref of admitted) {
    const resourceKey = prResourceKey(ref.owner, ref.repo, ref.prNumber);
    if (
      !(await approveAwaiting(
        client,
        resourceKey,
        signal.kind,
        signal.kind === "workflow_run" ? signal.headSha : undefined,
      ))
    ) {
      throw new Error("Locked awaiting approval changed during delivery");
    }
    const deferredRef = { ...ref, headSha: DEFERRED_HEAD_SHA };
    events.push(
      ...(await dispatchAutoWork(boss, tx, "review", deferredRef, resourceKey, correlation, () =>
        createReviewWorkItem(client, {
          webhookEventId: event.id,
          ref: deferredRef,
          source: "auto",
          ackTargets: [{ kind: "pr", prNumber: ref.prNumber }],
        }),
      )),
    );
  }
  events.push({ name: decision, fields: { signal: signal.kind, ...correlation } });
  return events;
}

export async function runDelivery(
  pool: Pool,
  boss: PgBoss,
  cfg: Pick<Config, "features"> & { readonly ask?: Partial<AskQuotaConfig> },
  command: IntakeCommand,
  log: RequestLogger,
) {
  const completed = await inTransaction(pool, async (client) => {
    const tx = new DeliveryTx(
      client,
      command.kind === "slash" ? command.input.headers : command.headers,
    );
    let events: DeferredIntakeEvent[] = [];
    switch (command.kind) {
      case "ignored":
        await tx.insert(command.decision);
        break;
      case "pull_request":
        events = await applyPullRequest(boss, tx, command, cfg.features);
        break;
      case "review_approved":
        events = await applyReviewApproved(boss, tx, command.signal);
        break;
      case "ci_refresh": {
        const event = await tx.insert("ci_projection_enqueued");
        if (!event.duplicate) {
          const result = await requestHeadCiProjection(
            boss,
            {
              installationId: command.data.installationId,
              owner: command.data.owner,
              repo: command.data.repo,
              headSha: command.data.headSha,
              ...jobCorrelation(event.id, command.headers),
            },
            { kind: "intake", client },
          );
          events = [
            {
              name: "ci_projection_enqueued",
              fields: {
                owner: command.data.owner,
                repo: command.data.repo,
                headSha: command.data.headSha,
                prCount: command.data.prNumbers.length,
                result,
              },
            },
          ];
        }
        break;
      }
      case "ci_state": {
        const event = await tx.insert("ci_state_applied");
        if (!event.duplicate) {
          const applied = await applyPrHeadCiFact(client, {
            owner: command.data.owner,
            repo: command.data.repo,
            headSha: command.data.headSha,
            fact: command.data.fact,
          });
          events.push({
            name: "ci_state_applied",
            fields: {
              owner: command.data.owner,
              repo: command.data.repo,
              headSha: command.data.headSha,
              name: command.data.fact.name,
              accepted: applied.accepted,
              version: applied.version,
            },
          });
          if (applied.accepted) {
            if (applied.previousRollup !== applied.rollup) {
              tx.afterCommit.push(() => {
                captureCiStateChanged({
                  installationId: command.data.installationId,
                  owner: command.data.owner,
                  repo: command.data.repo,
                  headSha: command.data.headSha,
                  fromRollup: applied.previousRollup,
                  toRollup: applied.rollup,
                  version: applied.version,
                });
              });
            }
            const result = await requestHeadCiProjection(
              boss,
              {
                installationId: command.data.installationId,
                owner: command.data.owner,
                repo: command.data.repo,
                headSha: command.data.headSha,
                ...jobCorrelation(event.id, command.headers),
              },
              { kind: "intake", client },
            );
            events.push({
              name: "ci_projection_enqueued",
              fields: {
                owner: command.data.owner,
                repo: command.data.repo,
                headSha: command.data.headSha,
                result,
              },
            });
          }
        }
        break;
      }
      case "slash":
        events = await applySlashCommandIntake(
          boss,
          tx,
          command.input,
          cfg.features,
          resolveAskQuotaConfig(cfg.ask),
        );
        break;
      case "verification_reply": {
        const triggerKind = command.triggerKind ?? "thread_reply";
        const event = await tx.insert("verification_reply");
        if (!event.duplicate) {
          const ref: PrRef = {
            owner: command.owner,
            repo: command.repo,
            prNumber: command.prNumber,
            installationId: command.installationId,
            headSha: DEFERRED_HEAD_SHA,
            ...(command.repositorySizeKb != null
              ? { repositorySizeKb: command.repositorySizeKb }
              : {}),
          };
          const resourceKey = prResourceKey(ref.owner, ref.repo, ref.prNumber);
          await acquireAutoWorkIntakeLock(client, { kind: "verification", resourceKey });
          const queued = await fetchActiveVerificationWorkItem(client, resourceKey, ["queued"]);
          if (
            queued != null &&
            (await coalesceQueuedVerificationWorkItem(
              client,
              queued.id,
              command.targetThreadCommentId,
            ))
          ) {
            events = [
              {
                name: "agent_work_coalesced",
                fields: {
                  type: "verification",
                  source: "auto",
                  workItemId: queued.id,
                  resourceKey,
                  triggerKind,
                },
              },
            ];
          } else {
            const recentCount =
              triggerKind === "thread_reply"
                ? await countRecentAutoReplyVerifications(
                    client,
                    resourceKey,
                    VERIFICATION_AUTO_REPLY_WINDOW_MINUTES,
                  )
                : 0;
            if (
              triggerKind === "thread_reply" &&
              recentCount >= VERIFICATION_AUTO_REPLY_MAX_PER_WINDOW
            ) {
              events = [
                {
                  name: "ignored_verification_reply_rate_limited",
                  fields: { resourceKey, triggerKind, recentCount },
                },
              ];
            } else {
              const workItemId = await createVerificationWorkItem(client, {
                webhookEventId: event.id,
                ref,
                source: "auto",
                triggerKind,
                ...(command.targetThreadCommentId != null
                  ? { targetThreadCommentIds: [command.targetThreadCommentId] }
                  : {}),
              });
              const correlation = jobCorrelation(event.id, command.headers);
              await enqueueLeasedWorkItem(
                boss,
                client,
                "verification",
                ref,
                workItemId,
                correlation,
              );
              events = [
                {
                  name: "agent_work_enqueued",
                  fields: {
                    type: "verification",
                    source: "auto",
                    workItemId,
                    resourceKey,
                    triggerKind,
                    ...correlation,
                  },
                },
              ];
            }
          }
        }
        break;
      }
      default: {
        const _exhaustive: never = command;
        throw new Error(`Unknown intake command: ${String(_exhaustive)}`);
      }
    }
    tx.events.push(...events);
    return tx;
  });

  for (const action of completed.afterCommit) {
    try {
      action();
    } catch (error) {
      const code = errorCode(error);
      const message = errorMessage(error);
      const fields = {
        message,
        ...(code != null ? { errorCode: code } : {}),
      };
      recordEvent(log, "intake_after_commit_failed", fields, "warn");
      logWarn("intake_after_commit_failed", fields);
    }
  }
  for (const event of completed.lifecycleEvents) {
    try {
      captureEvent(event);
    } catch (error) {
      const code = errorCode(error);
      const message = errorMessage(error);
      const fields = {
        eventName: event.event,
        message,
        ...(code != null ? { errorCode: code } : {}),
      };
      recordEvent(log, "intake_lifecycle_event_failed", fields, "warn");
      logWarn("intake_lifecycle_event_failed", fields);
    }
  }
  for (const event of completed.events)
    recordEvent(log, event.name, event.fields, event.level ?? "info");
}
