import {
  type Config,
  IGNORED_BOT_SLASH_COMMAND,
  IGNORED_REVIEW_APPROVAL_MAINTAINER_REQUIRED,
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
import {
  evaluateActorAdmission,
  resolveActorPermissionSync,
  type CollaboratorPermissionRequest,
  type LivePermissionResolver,
  type WebhookActorPermissionSource,
} from "../security/actorAdmission.ts";
import type { ActorCapability, RepoPermissionLevel, TenantScope } from "../security/contracts.ts";
import type { ParsedGithubEvent } from "./parseGithubPayload.ts";
import { codeAnchorFromReviewComment, prNumbersForCiHead } from "./payloads.ts";

export type IntakeAuthorizationContext = {
  readonly permission?: RepoPermissionLevel;
  readonly senderPermission?: RepoPermissionLevel;
  readonly reviewPermission?: RepoPermissionLevel;
  readonly commentPermission?: RepoPermissionLevel;
  readonly resolver?: LivePermissionResolver;
  readonly scope?: TenantScope;
};

export type IntakeAuthorizationInput =
  | IntakeAuthorizationContext
  | RepoPermissionLevel
  | LivePermissionResolver;

function normalizeAuthorization(
  input: IntakeAuthorizationInput | undefined,
): IntakeAuthorizationContext {
  if (input === undefined) return {};
  if (typeof input === "string") {
    return {
      permission: input,
      senderPermission: input,
      reviewPermission: input,
      commentPermission: input,
    };
  }
  if ("peekPermission" in input && "evaluate" in input) {
    return { resolver: input };
  }
  return input;
}

function capabilityForCommand(command: string): ActorCapability {
  switch (command) {
    case "ask":
      return "ask_trigger";
    case "describe":
      return "describe_trigger";
    case "verify":
      return "verification_trigger";
    case "cancel":
      return "cancel_work";
    case "dismiss":
      return "dismiss_finding";
    default:
      return "review_trigger";
  }
}

function actorScope(
  installationId: number,
  repository: {
    readonly id?: number;
    readonly owner: { readonly login: string };
    readonly name: string;
  },
  prNumber: number,
): TenantScope | undefined {
  if (repository.id == null) return undefined;
  return {
    installationId,
    repoId: repository.id,
    owner: repository.owner.login,
    repo: repository.name,
    prNumber,
  };
}

function permissionForActor(
  auth: IntakeAuthorizationContext,
  explicit: RepoPermissionLevel | undefined,
  request: CollaboratorPermissionRequest,
): RepoPermissionLevel | undefined {
  if (explicit !== undefined) return explicit;
  if (auth.permission !== undefined) return auth.permission;
  if (auth.resolver === undefined) return undefined;
  const source: WebhookActorPermissionSource = {
    resolver: auth.resolver,
    ...(auth.scope !== undefined ? { scope: auth.scope } : {}),
  };
  return resolveActorPermissionSync(source, request);
}

function findingReplyVerification(
  cfg: Pick<Config, "features" | "associations">,
  headers: WebhookHeaders,
  event: Extract<ParsedGithubEvent, { name: "pull_request_review_comment" }>,
  bot?: BotIdentity,
  authInput?: IntakeAuthorizationInput,
): IntakeCommand | { readonly kind: "auth_required" } | undefined {
  const auth = normalizeAuthorization(authInput);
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
  if (comment.user.type?.toLowerCase() === "bot") {
    return { kind: "ignored", headers, decision: IGNORED_BOT_SLASH_COMMAND };
  }
  if (bot == null) return { kind: "auth_required" };
  if (comment.user.id === bot.userId) {
    return undefined;
  }
  const scope = actorScope(installation.id, repository, pr.number);
  const permission = permissionForActor(
    { ...auth, ...(scope !== undefined ? { scope } : {}) },
    auth.commentPermission,
    {
      installationId: installation.id,
      repoId: repository.id ?? 0,
      owner: repository.owner.login,
      repo: repository.name,
      username: comment.user.login ?? "",
      userId: comment.user.id,
    },
  );
  if (permission !== undefined) {
    const decision = evaluateActorAdmission({
      scope: scope ?? {
        installationId: installation.id,
        repoId: repository.id ?? 0,
        owner: repository.owner.login,
        repo: repository.name,
        prNumber: pr.number,
      },
      actorLogin: comment.user.login ?? "",
      ...(comment.user.type != null ? { actorType: comment.user.type } : {}),
      permission,
      capability: "verification_trigger",
    });
    if (!decision.allowed) {
      return { kind: "ignored", headers, decision: IGNORED_UNAUTHORIZED_SLASH };
    }
  } else if (
    !isSlashAssociationAllowed(cfg.associations.slashAllowed, comment.author_association)
  ) {
    return { kind: "ignored", headers, decision: IGNORED_UNAUTHORIZED_SLASH };
  }
  return {
    kind: "verification_reply",
    headers,
    installationId: installation.id,
    owner: repository.owner.login,
    repo: repository.name,
    prNumber: pr.number,
    ...(repository.id != null ? { repoId: repository.id } : {}),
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
  authInput?: IntakeAuthorizationInput,
): IntakeCommand | { readonly kind: "auth_required" } {
  const ignored = (decision: string): IntakeCommand => ({ kind: "ignored", headers, decision });
  const auth = normalizeAuthorization(authInput);
  const authorize = (
    id: number,
    association: string | null | undefined,
    type?: string,
    options?: {
      readonly permission?: RepoPermissionLevel;
      readonly actorLogin?: string | null;
      readonly capability?: ActorCapability;
      readonly scope?: TenantScope;
    },
  ) => {
    if (type?.toLowerCase() === "bot") return ignored(IGNORED_BOT_SLASH_COMMAND);
    if (bot == null) return { kind: "auth_required" } as const;
    if (id === bot.userId) return ignored(IGNORED_BOT_SLASH_COMMAND);
    if (options?.permission !== undefined) {
      const decision = evaluateActorAdmission({
        scope: options.scope ?? {
          installationId: 0,
          repoId: 0,
          owner: "",
          repo: "",
          prNumber: 0,
        },
        actorLogin: options.actorLogin ?? "",
        ...(type !== undefined ? { actorType: type } : {}),
        permission: options.permission,
        capability: options.capability ?? "review_trigger",
      });
      return decision.allowed ? bot : ignored(IGNORED_UNAUTHORIZED_SLASH);
    }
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
          ...(repository.id != null ? { repoId: repository.id } : {}),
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
      return ignored(IGNORED_REVIEW_APPROVAL_MAINTAINER_REQUIRED);
    case "pull_request_review": {
      if (cfg.features.review !== "approval") return ignored(IGNORED_REVIEW_APPROVAL_NOT_ENABLED);
      const { review, repository, pull_request: pr, installation } = event.data;
      const scope = actorScope(installation.id, repository, pr.number);
      const reviewPermission = permissionForActor(
        { ...auth, ...(scope !== undefined ? { scope } : {}) },
        auth.reviewPermission,
        {
          installationId: installation.id,
          repoId: repository.id ?? 0,
          owner: repository.owner.login,
          repo: repository.name,
          username: review.user.login ?? "",
          userId: review.user.id,
        },
      );
      const gate = authorize(review.user.id, review.author_association, review.user.type, {
        ...(reviewPermission !== undefined ? { permission: reviewPermission } : {}),
        actorLogin: review.user.login,
        capability: "review_trigger",
        ...(scope !== undefined ? { scope } : {}),
      });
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
            ...(repository.id != null ? { repoId: repository.id } : {}),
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
      if (sender == null) {
        return ignored(IGNORED_UNAUTHORIZED_SLASH);
      }
      const scope = actorScope(installation.id, repository, pr.number);
      const senderPermission = permissionForActor(
        { ...auth, ...(scope !== undefined ? { scope } : {}) },
        auth.senderPermission,
        {
          installationId: installation.id,
          repoId: repository.id ?? 0,
          owner: repository.owner.login,
          repo: repository.name,
          username: sender.login ?? "",
          userId: sender.id,
        },
      );
      const gate = authorize(sender.id, sender.author_association ?? null, sender.type, {
        ...(senderPermission !== undefined ? { permission: senderPermission } : {}),
        actorLogin: sender.login,
        capability: "verification_trigger",
        ...(scope !== undefined ? { scope } : {}),
      });
      if ("kind" in gate) return gate;
      const rootCommentId = thread?.comments?.[0]?.id;
      return {
        kind: "verification_reply",
        headers,
        installationId: installation.id,
        owner: repository.owner.login,
        repo: repository.name,
        prNumber: pr.number,
        ...(repository.id != null ? { repoId: repository.id } : {}),
        ...(repository.size != null ? { repositorySizeKb: repository.size } : {}),
        triggerKind: action === "resolved" ? "thread_resolved" : "thread_unresolved",
        ...(rootCommentId != null ? { targetThreadCommentId: rootCommentId } : {}),
      };
    }
    case "issue_comment":
    case "pull_request_review_comment": {
      if (event.name === "pull_request_review_comment") {
        const reply = findingReplyVerification(cfg, headers, event, bot, authInput);
        if (reply) return reply;
      }
      const { comment, installation, repository } = event.data;
      const body = comment.body ?? "";
      const slash = parseSlashCommand(body);
      const command = slash ?? "ask";
      const prNumber =
        event.name === "issue_comment" ? event.data.issue.number : event.data.pull_request.number;
      const scope = actorScope(installation.id, repository, prNumber);
      const commentPermission = permissionForActor(
        { ...auth, ...(scope !== undefined ? { scope } : {}) },
        auth.commentPermission,
        {
          installationId: installation.id,
          repoId: repository.id ?? 0,
          owner: repository.owner.login,
          repo: repository.name,
          username: comment.user.login ?? "",
          userId: comment.user.id,
        },
      );
      const gate = authorize(comment.user.id, comment.author_association, comment.user.type, {
        ...(commentPermission !== undefined ? { permission: commentPermission } : {}),
        actorLogin: comment.user.login,
        capability: capabilityForCommand(command),
        ...(scope !== undefined ? { scope } : {}),
      });
      if ("kind" in gate) return gate;
      if (!slash && !commentMentionsBot(body, gate.login))
        return ignored("ignored_no_slash_command");
      let maintainerAuthorized = false;
      if (command === "dismiss") {
        if (
          commentPermission === undefined &&
          !isSlashAssociationAllowed(
            cfg.associations.maintainerDecision,
            comment.author_association,
          )
        ) {
          return ignored(IGNORED_UNAUTHORIZED_SLASH);
        }
        maintainerAuthorized = true;
      }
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
          ...(repository.id != null ? { repoId: repository.id } : {}),
          repositorySizeKb: repository.size,
          ...fields,
          commenterId: comment.user.id,
          ...(slash ? { commenterLogin: comment.user.login ?? undefined } : {}),
          commentId: comment.id,
          body,
          command,
          ...(command === "ask" ? { botLogin: gate.login } : {}),
          ...(maintainerAuthorized ? { maintainerAuthorized: true } : {}),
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

async function resolveEventPermissions(
  resolver: LivePermissionResolver,
  event: ParsedGithubEvent,
): Promise<IntakeAuthorizationContext> {
  const evaluate = async (
    scope: TenantScope | undefined,
    actor: { readonly login?: string | null; readonly type?: string },
    capability: ActorCapability,
  ): Promise<RepoPermissionLevel | undefined> => {
    if (scope === undefined) return undefined;
    if (actor.login == null || actor.login.trim().length === 0) return "none";
    try {
      const decision = await resolver.evaluate({
        scope,
        actorLogin: actor.login,
        ...(actor.type !== undefined ? { actorType: actor.type } : {}),
        capability,
      });
      return decision.permission;
    } catch {
      return "none";
    }
  };
  switch (event.name) {
    case "pull_request_review": {
      const { installation, repository, pull_request: pr, review } = event.data;
      return {
        reviewPermission: await evaluate(
          actorScope(installation.id, repository, pr.number),
          review.user,
          "review_trigger",
        ),
      };
    }
    case "pull_request_review_thread": {
      const { installation, repository, pull_request: pr, sender } = event.data;
      if (sender == null) return {};
      return {
        senderPermission: await evaluate(
          actorScope(installation.id, repository, pr.number),
          sender,
          "verification_trigger",
        ),
      };
    }
    case "issue_comment":
    case "pull_request_review_comment": {
      const { installation, repository, comment } = event.data;
      const prNumber =
        event.name === "issue_comment" ? event.data.issue.number : event.data.pull_request.number;
      const slash = parseSlashCommand(comment.body ?? "");
      const capability =
        slash !== null
          ? capabilityForCommand(slash)
          : event.name === "pull_request_review_comment"
            ? "verification_trigger"
            : "ask_trigger";
      return {
        commentPermission: await evaluate(
          actorScope(installation.id, repository, prNumber),
          comment.user,
          capability,
        ),
      };
    }
    case "ignored":
    case "pull_request":
    case "workflow_run_started":
    case "workflow_run":
    case "check_suite":
    case "check_run":
    case "status":
      return {};
    default: {
      const exhaustive: never = event;
      void exhaustive;
      return {};
    }
  }
}

export async function resolveIntakeCommand(
  cfg: Pick<Config, "features" | "associations" | "github">,
  headers: WebhookHeaders,
  event: ParsedGithubEvent,
  options: { readonly bot?: BotIdentity; readonly resolver?: LivePermissionResolver } = {},
): Promise<IntakeCommand | { readonly kind: "auth_required" }> {
  const permissions =
    options.resolver === undefined ? {} : await resolveEventPermissions(options.resolver, event);
  return toIntakeCommand(cfg, headers, event, options.bot, {
    ...permissions,
    ...(options.resolver !== undefined ? { resolver: options.resolver } : {}),
  });
}
