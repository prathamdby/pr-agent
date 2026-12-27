import {
  type Config,
  IGNORED_BOT_SLASH_COMMAND,
  IGNORED_REVIEW_APPROVAL_NOT_ENABLED,
  IGNORED_UNAUTHORIZED_SLASH,
  OWN_COMMIT_STATUS_CONTEXT,
} from "../settings/index.ts";
import type { BotIdentity } from "../github/appAuth.ts";
import type { IntakeCommand } from "../agentWork/intake/delivery.ts";
import type { SlashCommandInput } from "../agentWork/intake/slashIntake.ts";
import type { WebhookHeaders } from "../agentWork/types.ts";
import {
  commentMentionsBot,
  isSlashAssociationAllowed,
  parseSlashCommand,
  reviewAuthorTrust,
} from "../commands/parseCommand.ts";

import { isOwnCiCheck, observedAtFromGithub } from "../review/ci.ts";
import type { ParsedGithubEvent } from "./parseGithubPayload.ts";
import { codeAnchorFromReviewComment, prNumbersForCiHead } from "./payloads.ts";

function findingReplyVerification(
  cfg: Pick<Config, "features">,
  headers: WebhookHeaders,
  event: Extract<ParsedGithubEvent, { name: "pull_request_review_comment" }>,
  bot?: BotIdentity,
): IntakeCommand | { readonly kind: "auth_required" } | undefined {
  const { comment, installation, repository, pull_request: pr } = event.data;
  const body = comment.body ?? "";
  if (
    parseSlashCommand(body) != null ||
    comment.in_reply_to_id == null ||
    cfg.features.verification !== "auto" ||
    (bot != null && commentMentionsBot(body, bot.login))
  ) {
    return undefined;
  }
  if (bot == null) return { kind: "auth_required" };
  if (comment.user.id === bot.userId) {
    return undefined;
  }
  return {
    kind: "verification_reply",
    headers,
    installationId: installation.id,
    owner: repository.owner.login,
    repo: repository.name,
    prNumber: pr.number,
    ...(repository.size != null ? { repositorySizeKb: repository.size } : {}),
    triggerKind: "thread_reply",
    targetThreadCommentId: comment.in_reply_to_id,
  };
}

export function toIntakeCommand(
  cfg: Pick<Config, "features" | "associations" | "github">,
  headers: WebhookHeaders,
  event: ParsedGithubEvent,
  bot?: BotIdentity,
): IntakeCommand | { readonly kind: "auth_required" } {
  const ignored = (decision: string): IntakeCommand => ({ kind: "ignored", headers, decision });
  const authorize = (id: number, association: string | null | undefined, type?: string) => {
    if (type?.toLowerCase() === "bot") return ignored(IGNORED_BOT_SLASH_COMMAND);
    if (bot == null) return { kind: "auth_required" } as const;
    if (id === bot.userId) return ignored(IGNORED_BOT_SLASH_COMMAND);
    return isSlashAssociationAllowed(cfg.associations.slashAllowed, association)
      ? bot
      : ignored(IGNORED_UNAUTHORIZED_SLASH);
  };

  switch (event.name) {
    case "ignored":
      return ignored(`ignored_event_${headers.event || "missing"}`);
    case "pull_request": {
      const { repository, pull_request: pr, installation, action, before } = event.data;
      return {
        kind: "pull_request",
        headers,
        ref: {
          owner: repository.owner.login,
          repo: repository.name,
          prNumber: pr.number,
          headSha: pr.head.sha,
          installationId: installation.id,
          repositorySizeKb: repository.size,
        },
        action,
        opts: {
          authorTrust: reviewAuthorTrust(pr),
          pushBeforeSha: before,
          merged: pr.merged,
          lifecycle:
            (action === "closed" || action === "reopened") && pr.updated_at != null
              ? {
                  state: action === "reopened" ? "open" : pr.merged ? "merged" : "closed",
                  observedAt: pr.updated_at,
                }
              : undefined,
        },
      };
    }
    case "workflow_run_started":
      if (cfg.features.review !== "approval") return ignored(IGNORED_REVIEW_APPROVAL_NOT_ENABLED);
      return {
        kind: "review_approved",
        headers,
        signal: {
          kind: "workflow_run",
          installationId: event.data.installation.id,
          owner: event.data.repository.owner.login,
          repo: event.data.repository.name,
          headSha: event.data.workflow_run.head_sha,
          prNumbers: prNumbersForCiHead(
            event.data.workflow_run.head_sha,
            event.data.workflow_run.pull_requests,
          ),
        },
      };
    case "pull_request_review": {
      if (cfg.features.review !== "approval") return ignored(IGNORED_REVIEW_APPROVAL_NOT_ENABLED);
      const { review, repository, pull_request: pr, installation } = event.data;
      const gate = authorize(review.user.id, review.author_association, review.user.type);
      if ("kind" in gate) return gate;
      return {
        kind: "review_approved",
        headers,
        signal: {
          kind: "pull_request_review",
          ref: {
            owner: repository.owner.login,
            repo: repository.name,
            prNumber: pr.number,
            headSha: pr.head.sha,
            installationId: installation.id,
            repositorySizeKb: repository.size,
          },
        },
      };
    }
    case "pull_request_review_thread": {
      if (cfg.features.verification !== "auto") {
        return ignored("ignored_verification_not_auto");
      }
      const { installation, repository, pull_request: pr, action, thread, sender } = event.data;
      if (
        sender != null &&
        (sender.type?.toLowerCase() === "bot" || (bot != null && sender.id === bot.userId))
      ) {
        return ignored("ignored_bot_thread_action");
      }
      const rootCommentId = thread?.comments?.[0]?.id;
      return {
        kind: "verification_reply",
        headers,
        installationId: installation.id,
        owner: repository.owner.login,
        repo: repository.name,
        prNumber: pr.number,
        ...(repository.size != null ? { repositorySizeKb: repository.size } : {}),
        triggerKind: action === "resolved" ? "thread_resolved" : "thread_unresolved",
        ...(rootCommentId != null ? { targetThreadCommentId: rootCommentId } : {}),
      };
    }
    case "issue_comment":
    case "pull_request_review_comment": {
      if (event.name === "pull_request_review_comment") {
        const reply = findingReplyVerification(cfg, headers, event, bot);
        if (reply) return reply;
      }
      const { comment, installation, repository } = event.data;
      const body = comment.body ?? "";
      const slash = parseSlashCommand(body);
      const gate = authorize(comment.user.id, comment.author_association, comment.user.type);
      if ("kind" in gate) return gate;
      if (!slash && !commentMentionsBot(body, gate.login))
        return ignored("ignored_no_slash_command");
      const command = slash ?? "ask";
      const fields: Pick<SlashCommandInput, "prNumber" | "replyTarget" | "codeAnchor"> =
        event.name === "issue_comment"
          ? {
              prNumber: event.data.issue.number,
              replyTarget: { kind: "prConversation", prNumber: event.data.issue.number },
            }
          : {
              prNumber: event.data.pull_request.number,
              replyTarget: {
                kind: "inlineReviewThread",
                prNumber: event.data.pull_request.number,
                inReplyToCommentId: event.data.comment.in_reply_to_id ?? event.data.comment.id,
              },
              codeAnchor: codeAnchorFromReviewComment(event.data.comment),
            };
      return {
        kind: "slash",
        input: {
          headers,
          installationId: installation.id,
          owner: repository.owner.login,
          repo: repository.name,
          repositorySizeKb: repository.size,
          ...fields,
          commenterId: comment.user.id,
          ...(slash ? { commenterLogin: comment.user.login ?? undefined } : {}),
          commentId: comment.id,
          body,
          command,
          ...(command === "triage"
            ? event.name === "issue_comment"
              ? { triageScope: "all" as const }
              : {
                  triageScope:
                    event.data.comment.in_reply_to_id != null ? ("thread" as const) : undefined,
                  threadAnchorCommentId: event.data.comment.in_reply_to_id ?? undefined,
                  needsThreadRootResolution: event.data.comment.in_reply_to_id != null,
                }
            : {}),
          ...(command === "ask" ? { botLogin: gate.login } : {}),
        },
      };
    }
    case "workflow_run":
    case "check_suite": {
      const { installation, repository } = event.data;
      const run = event.name === "workflow_run" ? event.data.workflow_run : event.data.check_suite;
      if (
        event.name === "check_suite" &&
        isOwnCiCheck(
          { githubAppId: cfg.github.appId },
          { app_id: event.data.check_suite.app?.id ?? null, external_id: null },
        )
      ) {
        return ignored("ignored_own_check_suite");
      }
      return {
        kind: "ci_refresh",
        headers,
        data: {
          installationId: installation.id,
          owner: repository.owner.login,
          repo: repository.name,
          headSha: run.head_sha,
          prNumbers: prNumbersForCiHead(run.head_sha, run.pull_requests),
        },
      };
    }
    case "check_run": {
      const { installation, repository, check_run: run } = event.data;
      if (
        isOwnCiCheck(
          { githubAppId: cfg.github.appId },
          { app_id: run.app?.id ?? null, external_id: run.external_id ?? null },
        )
      ) {
        return ignored("ignored_own_check_run");
      }
      return {
        kind: "ci_state",
        headers,
        data: {
          installationId: installation.id,
          owner: repository.owner.login,
          repo: repository.name,
          headSha: run.head_sha,
          fact: {
            name: run.name,
            source: "check_run",
            status: run.status,
            conclusion: run.conclusion,
            url: run.html_url ?? null,
            external_id: run.external_id ?? null,
            app_id: run.app?.id ?? null,
            check_run_id: run.id,
            observed_at: observedAtFromGithub(run.completed_at, run.started_at),
          },
        },
      };
    }
    case "status": {
      const { installation, repository, context, sha, state, target_url, updated_at, created_at } =
        event.data;
      if (context === OWN_COMMIT_STATUS_CONTEXT) return ignored("ignored_own_commit_status");
      return {
        kind: "ci_state",
        headers,
        data: {
          installationId: installation.id,
          owner: repository.owner.login,
          repo: repository.name,
          headSha: sha,
          fact: {
            name: context,
            source: "status",
            status: state,
            conclusion: null,
            url: target_url ?? null,
            external_id: null,
            app_id: null,
            check_run_id: null,
            observed_at: observedAtFromGithub(updated_at, created_at),
          },
        },
      };
    }
    default: {
      const exhaustive: never = event;
      void exhaustive;
      return ignored(`ignored_unhandled_${headers.event || "missing"}`);
    }
  }
}
