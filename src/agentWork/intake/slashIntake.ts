import type { PoolClient } from "pg";
import type { PgBoss } from "pg-boss";
import {
  ASK_QUESTION_TOO_LONG_HINT,
  isReviewForceCommand,
  parseAskQuestion,
  parseDismissCommand,
} from "../../commands/parseCommand.ts";
import { redactOutboundSecrets } from "../../security/redact.ts";
import {
  ASK_THROTTLED_BODY,
  ASK_USAGE_HINT,
  DEFERRED_HEAD_SHA,
  DESCRIPTION_ALREADY_IN_PROGRESS,
  MAX_STORED_COMMENT_TEXT_LEN,
  sanitizeGithubLogin,
  type Features,
} from "../../settings/index.ts";
import {
  admitAsk,
  defaultAskQuotaConfig,
  type AskQuotaConfig,
  type AskQuotaRejectionReason,
} from "../askQuota.ts";
import {
  prResourceKey,
  type AckJobData,
  type AckTarget,
  type CodeAnchor,
  type JobCorrelation,
  type PrRef,
  type ReplyTarget,
  type WebhookHeaders,
} from "../types.ts";
import type { DeferredIntakeEvent, DeliveryTx } from "./delivery.ts";
import {
  acquireAutoWorkIntakeLock,
  approveAnyAwaiting,
  cancelActiveReviews,
  coalesceQueuedVerificationWorkItem,
  createDescriptionWorkItem,
  createReviewWorkItem,
  createVerificationWorkItem,
  enqueueAck,
  enqueueAsk,
  enqueueAskAckIdempotent,
  enqueueLeasedWorkItem,
  fetchActiveVerificationWorkItem,
  jobCorrelation,
} from "./workItemRepository.ts";

export type SlashCommandInput = {
  readonly headers: WebhookHeaders;
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly repoId?: number;
  readonly repositorySizeKb?: number;
  readonly prNumber: number;
  readonly commentId: number;
  readonly commenterId: number;
  readonly commenterLogin?: string;
  readonly body: string;
  readonly command: string;
  readonly replyTarget: ReplyTarget;
  readonly codeAnchor?: CodeAnchor;
  readonly botLogin?: string;
  readonly maintainerAuthorized?: boolean;
};

export type DismissFindingOutcome =
  | { readonly kind: "dismissed" }
  | { readonly kind: "not_found" }
  | { readonly kind: "unavailable" };

export type DismissFindingHook = (params: {
  readonly input: SlashCommandInput;
  readonly findingId: string;
}) => Promise<DismissFindingOutcome>;

export type AskIntakeInput = {
  readonly webhookEventId: string;
  readonly correlation: JobCorrelation;
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly repositorySizeKb?: number;
  readonly prNumber: number;
  readonly body: string;
  readonly replyTarget: ReplyTarget;
  readonly commentId: number;
  readonly commenterId: number;
  readonly codeAnchor?: CodeAnchor;
  readonly ackTargets: readonly AckTarget[];
  readonly askQuota: AskQuotaConfig;
  readonly botLogin?: string;
};

export type AskIntakeOutcome =
  | { readonly kind: "hint_acked"; readonly reason: "usage" | "too_long" }
  | { readonly kind: "throttled"; readonly reason: AskQuotaRejectionReason }
  | { readonly kind: "promoted"; readonly workItemId: string; readonly created: boolean }
  | { readonly kind: "already_exists_skipped"; readonly workItemId: string };

const clampText = (text: string) =>
  text.split("\u0000").join("").slice(0, MAX_STORED_COMMENT_TEXT_LEN);

export async function promoteAskFromWebhookEvent(
  boss: PgBoss,
  client: PoolClient,
  input: AskIntakeInput,
  existingPolicy: "skip" | "recover",
): Promise<AskIntakeOutcome> {
  const askParse = parseAskQuestion(input.body, input.botLogin);
  const ack: AckJobData = {
    kind: "ack",
    installationId: input.installationId,
    owner: input.owner,
    repo: input.repo,
    prNumber: input.prNumber,
    targets: input.ackTargets,
    commenterId: input.commenterId,
    ...input.correlation,
  };
  if (askParse.kind !== "ok") {
    const reason = askParse.kind === "too_long" ? "too_long" : "usage";
    await enqueueAskAckIdempotent(
      boss,
      client,
      {
        ...ack,
        reply: {
          target: input.replyTarget,
          body: reason === "too_long" ? ASK_QUESTION_TOO_LONG_HINT : ASK_USAGE_HINT,
        },
      },
      input.webhookEventId,
    );
    return { kind: "hint_acked", reason };
  }

  const ref: PrRef = {
    owner: input.owner,
    repo: input.repo,
    prNumber: input.prNumber,
    installationId: input.installationId,
    headSha: DEFERRED_HEAD_SHA,
    repositorySizeKb: input.repositorySizeKb,
  };
  const admission = await admitAsk(
    client,
    {
      webhookEventId: input.webhookEventId,
      ref,
      question: redactOutboundSecrets(askParse.question),
      replyTarget: input.replyTarget,
      commentId: input.commentId,
      commenterId: input.commenterId,
      codeAnchor: input.codeAnchor,
      ackTargets: input.ackTargets,
    },
    input.askQuota,
  );
  if (admission.kind === "throttled") {
    await enqueueAskAckIdempotent(
      boss,
      client,
      { ...ack, reply: { target: input.replyTarget, body: ASK_THROTTLED_BODY } },
      input.webhookEventId,
    );
    return { kind: "throttled", reason: admission.reason };
  }
  const shouldSkip =
    admission.kind === "retained"
      ? admission.webhookEventId !== input.webhookEventId || existingPolicy === "skip"
      : !admission.created && existingPolicy === "skip";
  if (shouldSkip) return { kind: "already_exists_skipped", workItemId: admission.id };

  await enqueueAskAckIdempotent(
    boss,
    client,
    { ...ack, workItemId: admission.id },
    input.webhookEventId,
  );
  await enqueueAsk(boss, client, ref, admission.id, input.correlation);
  return {
    kind: "promoted",
    workItemId: admission.id,
    created: admission.kind === "admitted" ? admission.created : false,
  };
}

function slashHelpBody(reviewCadence: Features["reviewCadence"]): string {
  const cadenceNote =
    reviewCadence === "every_push"
      ? "What runs automatically depends on the `FEATURE_*` settings, see docs/features.md. Review and describe fire on PR open in `auto` mode. With `FEATURE_REVIEW_CADENCE=every_push`, each later push to an open admitted pull request starts a review. A running `/review` finishes, and one follow-up then reviews the newest head."
      : "What runs automatically depends on the `FEATURE_*` settings (see docs/features.md). Review and describe fire on PR open in `auto` mode; later pushes need a manual `/review`.";
  return [
    "### PR Agent help",
    "",
    "Commands (first line of a **new** comment):",
    "- `/help` - show this message",
    "- `/ask <question>` - ask about this PR or a specific line (or mention the App bot for the same Q&A)",
    "- `/describe` - write the PR Agent description block (also runs when a PR opens). Title rewrite is on by default; set FEATURE_TITLE_REWRITE=false to keep the existing title",
    "- `/review` - review the PR for bugs (also runs when a PR opens in `auto`, or in `approval` mode for trusted authors and after maintainer approval for forks)",
    "- `/review force` - cancel any queued or in-progress review and start a new one on the latest commit",
    "- `/cancel` - cancel a queued or in-progress review on this PR",
    "- `/verify` - verify open findings against the current pull request head",
    "- `/dismiss <finding_id>` - dismiss a finding (maintainers only)",
    "",
    "Notes:",
    `- ${cadenceNote}`,
    "- `/describe` writes in the PR Agent description block and keeps your text outside it.",
    "- `/ask` and App-bot mentions load the shared discussion. They do not change finding severity, dismiss a finding, or edit a review summary.",
    "- `/cancel` stops the active review immediately and updates the progress stub with who cancelled it.",
    "- Edited comments are ignored for slash parsing in v1.",
  ].join("\n");
}

export async function applySlashCommandIntake(
  boss: PgBoss,
  tx: DeliveryTx,
  input: SlashCommandInput,
  features: Features,
  askQuota: AskQuotaConfig = defaultAskQuotaConfig(),
  dismissFinding?: DismissFindingHook,
): Promise<DeferredIntakeEvent[]> {
  const client = tx.client;
  const events: DeferredIntakeEvent[] = [];
  const command = input.command;
  const resourceKey = prResourceKey(input.owner, input.repo, input.prNumber);
  let reviewRefused: "closed" | "merged" | undefined;
  if (command === "review") {
    await tx.withReviewIntake(resourceKey, async (lifecycle) => {
      if (lifecycle && lifecycle.state !== "open") reviewRefused = lifecycle.state;
    });
  }
  const event = await tx.insert(
    reviewRefused == null ? `slash_${command}` : `ignored_slash_review_pr_${reviewRefused}`,
  );
  if (event.duplicate) return events;

  const correlation = jobCorrelation(event.id, input.headers);
  const ref: PrRef = {
    owner: input.owner,
    repo: input.repo,
    prNumber: input.prNumber,
    installationId: input.installationId,
    ...(input.repoId != null ? { repoId: input.repoId } : {}),
    headSha: DEFERRED_HEAD_SHA,
    repositorySizeKb: input.repositorySizeKb,
  };
  const targets: AckTarget[] = [
    { kind: "pr", prNumber: input.prNumber },
    input.replyTarget.kind === "prConversation"
      ? { kind: "issueComment", commentId: input.commentId }
      : { kind: "reviewComment", commentId: input.commentId },
  ];
  const sendAck = (
    extra: Partial<Pick<AckJobData, "workItemId" | "progress" | "cancelProgress" | "reply">>,
  ) =>
    enqueueAck(boss, client, {
      kind: "ack",
      installationId: input.installationId,
      owner: input.owner,
      repo: input.repo,
      prNumber: input.prNumber,
      targets,
      commenterId: input.commenterId,
      ...correlation,
      ...extra,
    });
  const replyAck = (body: string) => sendAck({ reply: { target: input.replyTarget, body } });

  const disabled: Record<string, boolean> = {
    ask: features.ask === "off",
    describe: features.describe === "off",
    verify: features.verification === "off",
  };
  if (disabled[command]) {
    await replyAck(
      `\`/${command}\` is disabled on this deployment (\`FEATURE_*\` settings; see docs/features.md).`,
    );
    events.push({ name: "ignored_disabled_slash_command", fields: { command } });
    return events;
  }

  switch (command) {
    case "help":
      await replyAck(slashHelpBody(features.reviewCadence));
      return events;

    case "ask": {
      const outcome = await promoteAskFromWebhookEvent(
        boss,
        client,
        {
          webhookEventId: event.id,
          correlation,
          installationId: input.installationId,
          owner: input.owner,
          repo: input.repo,
          repositorySizeKb: input.repositorySizeKb,
          prNumber: input.prNumber,
          body: input.body,
          replyTarget: input.replyTarget,
          commentId: input.commentId,
          commenterId: input.commenterId,
          codeAnchor: input.codeAnchor,
          ackTargets: targets,
          botLogin: input.botLogin,
          askQuota,
        },
        "skip",
      );
      if (outcome.kind === "throttled") {
        events.push({
          name: "agent_work_throttled",
          fields: { type: "ask", source: "slash", reason: outcome.reason, ...correlation },
        });
      } else if (outcome.kind === "promoted") {
        events.push({
          name: "agent_work_enqueued",
          fields: { type: "ask", source: "slash", workItemId: outcome.workItemId, ...correlation },
        });
      }
      return events;
    }

    case "describe": {
      await acquireAutoWorkIntakeLock(client, { kind: "description", resourceKey });
      const insert = await createDescriptionWorkItem(client, {
        webhookEventId: event.id,
        ref,
        source: "slash",
        userSupplement: clampText(`User invoked /describe with:\n${input.body}`),
        commenterId: input.commenterId,
        ackTargets: targets,
      });
      if (!insert.created) {
        await replyAck(DESCRIPTION_ALREADY_IN_PROGRESS);
        return events;
      }
      await sendAck({ workItemId: insert.id });
      await enqueueLeasedWorkItem(boss, client, "description", ref, insert.id, correlation);
      events.push({
        name: "agent_work_enqueued",
        fields: {
          type: "description",
          source: "slash",
          workItemId: insert.id,
          resourceKey,
          ...correlation,
        },
      });
      return events;
    }

    case "review": {
      if (reviewRefused) {
        await replyAck(
          reviewRefused === "closed"
            ? "This pull request is closed. Reopen it before running `/review`."
            : "This pull request is merged. Run `/review` on an open pull request.",
        );
        events.push({
          name: "review_intake_refused",
          fields: { resourceKey, source: "slash", reason: reviewRefused, ...correlation },
        });
        return events;
      }
      const force = isReviewForceCommand(input.body);
      let cancelProgress: AckJobData["cancelProgress"];
      if (force) {
        const attribution = {
          kind: "user" as const,
          login: sanitizeGithubLogin(input.commenterLogin ?? ""),
        };
        const cancelled = await cancelActiveReviews(client, resourceKey, attribution);
        tx.deferWorkLifecycle(
          ref,
          cancelled.map((r) => ({
            ...r,
            workType: "review" as const,
            lifecycleStatus: "cancelled" as const,
          })),
          "review_force",
          correlation,
        );
        if (cancelled[0]) {
          cancelProgress = {
            workItemId: cancelled[0].id,
            cancelledWorkItemIds: cancelled.map((r) => r.id),
            attribution,
          };
          events.push({
            name: "agent_work_cancel_requested",
            fields: {
              type: "review",
              source: "slash",
              workItemId: cancelled[0].id,
              resourceKey,
              cancelledCount: cancelled.length,
              cancelledByLogin: attribution.login,
              force: true,
              ...correlation,
            },
          });
        }
      }
      const insert = await createReviewWorkItem(client, {
        webhookEventId: event.id,
        ref,
        source: "slash",
        userSupplement: clampText(`User invoked /review with:\n${input.body}`),
        commenterId: input.commenterId,
        ackTargets: targets,
      });
      if (!insert.created) {
        await sendAck({
          ...(cancelProgress ? { cancelProgress } : {}),
          reply: {
            target: input.replyTarget,
            body: "A `/review` run is already queued or in progress for this pull request.",
          },
        });
        return events;
      }
      await sendAck({
        workItemId: insert.id,
        progress: { lens: "review", headSha: ref.headSha, source: "slash" },
        ...(cancelProgress
          ? {
              cancelProgress,
              reply: {
                target: input.replyTarget,
                body: "Cancelled the previous review and started a new one on the latest commit.",
              },
            }
          : {}),
      });
      await approveAnyAwaiting(client, resourceKey, "slash");
      await enqueueLeasedWorkItem(boss, client, "review", ref, insert.id, correlation);
      events.push({
        name: "agent_work_enqueued",
        fields: {
          type: "review",
          source: "slash",
          workItemId: insert.id,
          resourceKey,
          lens: "review",
          force,
          ...correlation,
        },
      });
      return events;
    }

    case "cancel": {
      await acquireAutoWorkIntakeLock(client, { kind: "review", resourceKey });
      const attribution = {
        kind: "user" as const,
        login: sanitizeGithubLogin(input.commenterLogin ?? ""),
      };
      const cancelled = await cancelActiveReviews(client, resourceKey, attribution);
      tx.deferWorkLifecycle(
        ref,
        cancelled.map((r) => ({
          ...r,
          workType: "review" as const,
          lifecycleStatus: "cancelled" as const,
        })),
        "slash_cancel",
        correlation,
      );
      if (!cancelled[0]) {
        await replyAck("No review is queued or in progress for this pull request.");
        events.push({ name: "ignored_slash_cancel_no_active_review", fields: { resourceKey } });
        return events;
      }
      await sendAck({
        cancelProgress: {
          workItemId: cancelled[0].id,
          cancelledWorkItemIds: cancelled.map((r) => r.id),
          attribution,
        },
        reply: { target: input.replyTarget, body: "Cancelled the in-progress review." },
      });
      events.push({
        name: "agent_work_cancel_requested",
        fields: {
          type: "review",
          source: "slash",
          workItemId: cancelled[0].id,
          resourceKey,
          cancelledCount: cancelled.length,
          cancelledByLogin: attribution.login,
          ...correlation,
        },
      });
      return events;
    }

    case "verify": {
      await acquireAutoWorkIntakeLock(client, { kind: "verification", resourceKey });
      const queued = await fetchActiveVerificationWorkItem(client, resourceKey, ["queued"]);
      if (queued && (await coalesceQueuedVerificationWorkItem(client, queued.id, undefined))) {
        await replyAck("A `/verify` run is already queued or in progress for this pull request.");
        return events;
      }
      const insert = await createVerificationWorkItem(client, {
        webhookEventId: event.id,
        ref,
        source: "slash",
        triggerKind: "slash",
        ackTargets: targets,
      });
      if (!insert.created) {
        await replyAck("A `/verify` run is already queued or in progress for this pull request.");
        return events;
      }
      await sendAck({ workItemId: insert.id });
      await enqueueLeasedWorkItem(boss, client, "verification", ref, insert.id, correlation);
      events.push({
        name: "agent_work_enqueued",
        fields: {
          type: "verification",
          source: "slash",
          workItemId: insert.id,
          resourceKey,
          ...correlation,
        },
      });
      return events;
    }

    case "dismiss": {
      const parsed = parseDismissCommand(input.body);
      if (parsed.kind !== "ok") {
        await replyAck("Usage: `/dismiss <finding_id>`.");
        events.push({
          name: "ignored_slash_dismiss_missing_finding_id",
          fields: { resourceKey, ...correlation },
        });
        return events;
      }
      if (input.maintainerAuthorized !== true) {
        await replyAck("Only maintainers can dismiss findings.");
        events.push({ name: "ignored_unauthorized_slash", fields: { command, ...correlation } });
        return events;
      }
      if (dismissFinding === undefined) {
        await replyAck("Finding dismissal is not available on this deployment.");
        events.push({
          name: "ignored_slash_dismiss_unavailable",
          fields: { findingId: parsed.findingId, ...correlation },
        });
        return events;
      }
      const outcome = await dismissFinding({ input, findingId: parsed.findingId });
      if (outcome.kind === "not_found") {
        await replyAck(`Finding \`${parsed.findingId}\` was not found on this pull request.`);
        events.push({
          name: "ignored_slash_dismiss_not_found",
          fields: { findingId: parsed.findingId, ...correlation },
        });
        return events;
      }
      if (outcome.kind === "unavailable") {
        await replyAck("Finding dismissal is not available on this deployment.");
        events.push({
          name: "ignored_slash_dismiss_unavailable",
          fields: { findingId: parsed.findingId, ...correlation },
        });
        return events;
      }
      await replyAck(`Dismissed finding \`${parsed.findingId}\`.`);
      events.push({
        name: "finding_dismissed",
        fields: { findingId: parsed.findingId, ...correlation },
      });
      return events;
    }

    default:
      await replyAck(`Unknown command \`/${command}\`. Run \`/help\` for available commands.`);
      events.push({ name: "ignored_unknown_slash_command", fields: { command } });
      return events;
  }
}
