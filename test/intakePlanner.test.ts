import { describe, expect, it, vi } from "vitest";
import {
  createLivePermissionResolver,
  type CollaboratorPermissionFetcher,
} from "../src/security/actorAdmission.ts";
import { resolveIntakeCommand, toIntakeCommand } from "../src/webhook/intakeCommand.ts";
import { parseGithubPayload } from "../src/webhook/parseGithubPayload.ts";
import { makeTestConfig } from "./helpers/config.ts";

const HEAD_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

const cfg = makeTestConfig();
const bot = { userId: 42, login: "pr-agent[bot]" };
const headers = { event: "issue_comment", delivery: "d1", rawBody: Buffer.from("{}") };
const repository = { id: 100, owner: { login: "acme" }, name: "app", size: 10 };
function commentEvent(
  body: string,
  inline = false,
  parent?: number,
  association: string | null = "MEMBER",
  userId = 7,
  userType?: string,
) {
  return parseGithubPayload(inline ? "pull_request_review_comment" : "issue_comment", {
    action: "created",
    installation: { id: 9 },
    repository,
    ...(inline ? { pull_request: { number: 7 } } : { issue: { number: 7, pull_request: {} } }),
    comment: {
      id: 100,
      user: { id: userId, login: "alice", ...(userType != null ? { type: userType } : {}) },
      author_association: association,
      body,
      ...(inline ? { path: "src/x.ts", line: 4, side: "RIGHT", in_reply_to_id: parent } : {}),
    },
  });
}

describe("pure intake commands", () => {
  it.each(["/review", "ordinary comment", "@pr-agent why?"])(
    "requires explicit identity before association and mention gates: %s",
    (body) => {
      expect(toIntakeCommand(cfg, headers, commentEvent(body, false, undefined, "NONE"))).toEqual({
        kind: "auth_required",
      });
    },
  );
  it.each(["/review", "@pr-agent why?"])(
    "ignores the resolved app identity before association: %s",
    (body) => {
      expect(
        toIntakeCommand(cfg, headers, commentEvent(body, false, undefined, "NONE", 42), bot),
      ).toMatchObject({ kind: "ignored", decision: "ignored_bot_slash_command" });
    },
  );
  it.each(["Bot", "bot"])(
    "ignores bot-authored issue_comment slash and mention without resolved identity: %s",
    (userType) => {
      for (const body of ["/review", "@pr-agent[bot] why?"]) {
        expect(
          toIntakeCommand(
            cfg,
            headers,
            commentEvent(body, false, undefined, "MEMBER", 7, userType),
          ),
        ).toMatchObject({ kind: "ignored", decision: "ignored_bot_slash_command" });
      }
    },
  );
  it.each(["Bot", "bot"])(
    "ignores inline bot slash comments without resolved identity: %s",
    (userType) => {
      expect(
        toIntakeCommand(cfg, headers, commentEvent("/review", true, 99, "MEMBER", 7, userType)),
      ).toMatchObject({ kind: "ignored", decision: "ignored_bot_slash_command" });
    },
  );
  it.each(["NONE", "FIRST_TIME_CONTRIBUTOR", null])(
    "rejects disallowed and absent association: %s",
    (association) => {
      expect(
        toIntakeCommand(cfg, headers, commentEvent("/review", false, undefined, association), bot),
      ).toMatchObject({ kind: "ignored", decision: "ignored_unauthorized_slash" });
    },
  );
  it("allows the star association policy", () => {
    expect(
      toIntakeCommand(
        makeTestConfig({ associations: { slashAllowed: new Set(["*"]) } }),
        headers,
        commentEvent("/review", false, undefined, "NONE"),
        bot,
      ),
    ).toMatchObject({ kind: "slash", input: { command: "review", commenterLogin: "alice" } });
  });
  it("ignores ordinary conversation comments after authorization", () => {
    expect(toIntakeCommand(cfg, headers, commentEvent("why?", false, 99), bot)).toMatchObject({
      kind: "ignored",
      decision: "ignored_no_slash_command",
    });
  });
  it.each([undefined, 99])(
    "inline ask replies to parent-or-self, not a resolved root: parent=%s",
    (parent) => {
      expect(
        toIntakeCommand(cfg, headers, commentEvent("@pr-agent[bot] why?", true, parent), bot),
      ).toMatchObject({
        kind: "slash",
        input: {
          command: "ask",
          commentId: 100,
          botLogin: bot.login,
          replyTarget: {
            kind: "inlineReviewThread",
            prNumber: 7,
            inReplyToCommentId: parent ?? 100,
          },
          codeAnchor: { path: "src/x.ts", line: 4, side: "RIGHT" },
        },
      });
    },
  );
  it("parses and enqueues verification on authorized pull_request_review_thread resolved and unresolved", () => {
    const threadHeaders = { event: "pull_request_review_thread", rawBody: Buffer.from("{}") };
    for (const action of ["resolved", "unresolved"] as const) {
      const event = parseGithubPayload("pull_request_review_thread", {
        action,
        installation: { id: 9 },
        repository,
        pull_request: { number: 7, author_association: "NONE" },
        sender: { id: 7, login: "maintainer", type: "User" },
        thread: {
          node_id: "PRRT_1",
          comments: [{ id: 99 }],
        },
      });
      expect(event.name).toBe("pull_request_review_thread");
      expect(
        toIntakeCommand(cfg, threadHeaders, event, bot, { senderPermission: "maintain" }),
      ).toMatchObject({
        kind: "verification_reply",
        owner: "acme",
        repo: "app",
        prNumber: 7,
        triggerKind: action === "resolved" ? "thread_resolved" : "thread_unresolved",
        targetThreadCommentId: 99,
      });
    }
    const missingSender = parseGithubPayload("pull_request_review_thread", {
      action: "resolved",
      installation: { id: 9 },
      repository,
      pull_request: { number: 7, author_association: "OWNER" },
      thread: { node_id: "PRRT_1", comments: [{ id: 99 }] },
    });
    expect(toIntakeCommand(cfg, threadHeaders, missingSender, bot)).toMatchObject({
      kind: "ignored",
      decision: "ignored_unauthorized_slash",
    });
    for (const association of ["NONE", "FIRST_TIMER"] as const) {
      const unauthorized = parseGithubPayload("pull_request_review_thread", {
        action: "resolved",
        installation: { id: 9 },
        repository,
        pull_request: { number: 7, author_association: association },
        sender: { id: 7, login: "outsider", type: "User" },
        thread: { node_id: "PRRT_1", comments: [{ id: 99 }] },
      });
      expect(toIntakeCommand(cfg, threadHeaders, unauthorized, bot)).toMatchObject({
        kind: "ignored",
        decision: "ignored_unauthorized_slash",
      });
    }
  });
  it("enqueues verification for authorized non-bot finding-thread replies and rejects bots and unauthorized actors", () => {
    const userEvent = commentEvent("why?", true, 99, "OWNER", 7, "User");
    expect(toIntakeCommand(cfg, headers, userEvent, bot)).toEqual({
      kind: "verification_reply",
      headers,
      installationId: 9,
      repoId: 100,
      owner: "acme",
      repo: "app",
      prNumber: 7,
      repositorySizeKb: 10,
      triggerKind: "thread_reply",
      targetThreadCommentId: 99,
    });
    expect(toIntakeCommand(cfg, headers, userEvent)).toEqual({ kind: "auth_required" });
    expect(
      toIntakeCommand(
        cfg,
        headers,
        commentEvent("not reproduced", true, 99, "OWNER", 7, "Bot"),
        bot,
      ),
    ).toMatchObject({
      kind: "ignored",
      decision: "ignored_bot_slash_command",
    });
    for (const association of ["NONE", "FIRST_TIMER"] as const) {
      expect(
        toIntakeCommand(
          cfg,
          headers,
          commentEvent("fixed locally", true, 99, association, 7, "User"),
          bot,
        ),
      ).toMatchObject({
        kind: "ignored",
        decision: "ignored_unauthorized_slash",
      });
    }
    expect(
      toIntakeCommand(
        cfg,
        headers,
        commentEvent("fixed locally", true, 99, "COLLABORATOR", 7, "User"),
        bot,
      ),
    ).toMatchObject({
      kind: "verification_reply",
      triggerKind: "thread_reply",
      targetThreadCommentId: 99,
    });
  });
  it("does not enqueue verification for self-replies, non-reply comments, slash/mentions, or non-auto modes", () => {
    const ignored = { kind: "ignored", decision: "ignored_no_slash_command" };
    expect(
      toIntakeCommand(
        cfg,
        headers,
        commentEvent("why?", true, 99, "OWNER", bot.userId, "User"),
        bot,
      ),
    ).toMatchObject({ kind: "ignored", decision: "ignored_bot_slash_command" });
    expect(
      toIntakeCommand(cfg, headers, commentEvent("why?", false, 99, "OWNER", 7, "User"), bot),
    ).toMatchObject(ignored);
    expect(
      toIntakeCommand(cfg, headers, commentEvent("why?", true, undefined, "OWNER", 7, "User"), bot),
    ).toMatchObject(ignored);
    expect(
      toIntakeCommand(
        cfg,
        headers,
        commentEvent("@pr-agent[bot] why?", true, 99, "OWNER", 7, "User"),
        bot,
      ),
    ).toMatchObject({ kind: "slash", input: { command: "ask" } });
    expect(
      toIntakeCommand(cfg, headers, commentEvent("/verify", true, 99, "OWNER", 7, "User"), bot),
    ).toMatchObject({ kind: "slash", input: { command: "verify" } });
    for (const verification of ["manual", "off"] as const) {
      expect(
        toIntakeCommand(
          makeTestConfig({ features: { verification } }),
          headers,
          commentEvent("why?", true, 99, "OWNER", 7, "User"),
          bot,
        ),
      ).toMatchObject(ignored);
    }
  });
  it("conversation mentions use the conversation surface", () => {
    expect(toIntakeCommand(cfg, headers, commentEvent("@pr-agent hey"), bot)).toMatchObject({
      kind: "slash",
      input: { command: "ask", replyTarget: { kind: "prConversation", prNumber: 7 } },
    });
  });
  it("maps a fork contributor open to maintainer approval", () => {
    const event = parseGithubPayload("pull_request", {
      action: "opened",
      installation: { id: 9 },
      repository,
      pull_request: {
        number: 7,
        author_association: "CONTRIBUTOR",
        head: { sha: HEAD_SHA, repo: { id: 2 } },
        base: { repo: { id: 1 } },
      },
    });
    expect(toIntakeCommand(cfg, headers, event)).toMatchObject({
      kind: "pull_request",
      action: "opened",
      opts: { authorTrust: "awaiting_maintainer_approval" },
    });
  });
  it.each([false, true])("maps close evidence without changing merged=%s", (merged) => {
    const event = parseGithubPayload("pull_request", {
      action: "closed",
      installation: { id: 9 },
      repository,
      pull_request: {
        number: 7,
        head: { sha: HEAD_SHA },
        merged,
        state: "closed",
        updated_at: "2026-10-01T00:00:01Z",
      },
    });
    expect(toIntakeCommand(cfg, headers, event)).toMatchObject({
      kind: "pull_request",
      action: "closed",
      opts: {
        merged,
        lifecycle: { state: merged ? "merged" : "closed", observedAt: "2026-10-01T00:00:01Z" },
      },
    });
  });
  it.each(["Bot", "bot"])("gates a bot approval without requesting auth: %s", (type) => {
    const event = parseGithubPayload("pull_request_review", {
      action: "submitted",
      installation: { id: 9 },
      repository,
      pull_request: { number: 7, head: { sha: HEAD_SHA } },
      review: { id: 1, state: "approved", user: { id: 7, type }, author_association: "MEMBER" },
    });
    const approvalCfg = makeTestConfig({ features: { ...cfg.features, review: "approval" } });
    expect(toIntakeCommand(approvalCfg, headers, event)).toMatchObject({
      kind: "ignored",
      decision: "ignored_bot_slash_command",
    });
    expect(
      toIntakeCommand(
        makeTestConfig({ features: { ...cfg.features, review: "manual" } }),
        headers,
        event,
      ),
    ).toMatchObject({ kind: "ignored", decision: "ignored_review_approval_not_enabled" });
  });
  it.each(["check_suite", "workflow_run"])(
    "preserves normalized matching-head CI targets: %s",
    (name) => {
      const event = parseGithubPayload(name, {
        action: "completed",
        installation: { id: 9 },
        repository,
        [name]: {
          id: 55,
          head_sha: HEAD_SHA,
          status: "completed",
          conclusion: "success",
          pull_requests: [
            { number: 7, head: { sha: HEAD_SHA } },
            { number: 8, head: { sha: OTHER_SHA } },
            { number: 7, head: { sha: HEAD_SHA } },
          ],
        },
      });
      expect(toIntakeCommand(cfg, headers, event)).toMatchObject({
        kind: "ci_refresh",
        data: {
          installationId: 9,
          owner: "acme",
          repo: "app",
          headSha: HEAD_SHA,
          prNumbers: [7],
        },
      });
    },
  );

  it("ignores workflow_run_started approval sources in approval mode", () => {
    const workflowHeaders = { event: "workflow_run", rawBody: Buffer.from("{}") };
    const event = parseGithubPayload("workflow_run", {
      action: "in_progress",
      installation: { id: 9 },
      repository,
      workflow_run: {
        id: 55,
        event: "pull_request",
        head_sha: HEAD_SHA,
        status: "in_progress",
        conclusion: null,
        pull_requests: [{ number: 7, head: { sha: HEAD_SHA } }],
      },
    });
    expect(event.name).toBe("workflow_run_started");
    expect(
      toIntakeCommand(
        makeTestConfig({ features: { ...cfg.features, review: "approval" } }),
        workflowHeaders,
        event,
        bot,
      ),
    ).toEqual({
      kind: "ignored",
      headers: workflowHeaders,
      decision: "ignored_review_approval_maintainer_required",
    });
    expect(
      toIntakeCommand(
        makeTestConfig({ features: { ...cfg.features, review: "auto" } }),
        workflowHeaders,
        event,
        bot,
      ),
    ).toEqual({
      kind: "ignored",
      headers: workflowHeaders,
      decision: "ignored_review_approval_not_enabled",
    });
  });

  it("gates /dismiss on maintainer associations", () => {
    const finding = "f_0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    const body = `/dismiss ${finding}`;
    expect(
      toIntakeCommand(
        makeTestConfig({ associations: { slashAllowed: new Set(["*"]) } }),
        headers,
        commentEvent(body, false, undefined, "CONTRIBUTOR"),
        bot,
      ),
    ).toMatchObject({ kind: "ignored", decision: "ignored_unauthorized_slash" });
    expect(
      toIntakeCommand(
        makeTestConfig({ associations: { slashAllowed: new Set(["*"]) } }),
        headers,
        commentEvent(body, false, undefined, "MEMBER"),
        bot,
      ),
    ).toMatchObject({
      kind: "slash",
      input: {
        command: "dismiss",
        maintainerAuthorized: true,
        commenterLogin: "alice",
      },
    });
    expect(
      toIntakeCommand(
        makeTestConfig({ associations: { slashAllowed: new Set(["*"]) } }),
        headers,
        commentEvent("`/dismiss f_0123456789ABCDEFGHJKMNPQRSTVWXYZ`", false, undefined, "MEMBER"),
        bot,
      ),
    ).toMatchObject({ kind: "ignored", decision: "ignored_no_slash_command" });
    expect(
      toIntakeCommand(
        makeTestConfig({ associations: { slashAllowed: new Set(["*"]) } }),
        headers,
        commentEvent("> /dismiss f_0123456789ABCDEFGHJKMNPQRSTVWXYZ", false, undefined, "MEMBER"),
        bot,
      ),
    ).toMatchObject({ kind: "ignored", decision: "ignored_no_slash_command" });
  });

  it("ignores pull_request_review_thread events sent by the bot itself", () => {
    const event = parseGithubPayload("pull_request_review_thread", {
      action: "resolved",
      installation: { id: 9 },
      repository,
      pull_request: { number: 7 },
      sender: { id: 99, login: "pr-agent[bot]", type: "Bot" },
      thread: { node_id: "PRRT_1", comments: [{ id: 101 }] },
    });
    expect(
      toIntakeCommand(
        { ...cfg, features: { ...cfg.features, verification: "auto" } },
        { event: "pull_request_review_thread", rawBody: Buffer.from("{}") },
        event,
        { userId: 99, login: "pr-agent[bot]" },
      ),
    ).toMatchObject({ kind: "ignored", decision: "ignored_bot_slash_command" });
  });

  it.each([
    { action: "resolved", sender: { id: 99, login: "pr-agent[bot]", type: "User" } },
    { action: "unresolved", sender: { id: 500, login: "other[bot]", type: "Bot" } },
  ])(
    "Harness Outside Judge: blocks self/bot pull_request_review_thread loops (%j)",
    ({ action, sender }) => {
      const event = parseGithubPayload("pull_request_review_thread", {
        action,
        installation: { id: 9 },
        repository,
        pull_request: { number: 7 },
        sender,
        thread: { node_id: "PRRT_2", comments: [{ id: 102 }] },
      });
      expect(
        toIntakeCommand(
          { ...cfg, features: { ...cfg.features, verification: "auto" } },
          { event: "pull_request_review_thread", rawBody: Buffer.from("{}") },
          event,
          { userId: 99, login: "pr-agent[bot]" },
        ),
      ).toMatchObject({ kind: "ignored", decision: "ignored_bot_slash_command" });
    },
  );
});

describe("toIntakeCommand live permission admission", () => {
  const threadHeaders = {
    event: "pull_request_review_thread",
    delivery: "d1",
    rawBody: Buffer.from("{}"),
  };
  const repoWithId = { id: 4242, owner: { login: "acme" }, name: "app", size: 10 };

  function threadEvent(prAssociation: string | null, sender?: Record<string, unknown>) {
    return parseGithubPayload("pull_request_review_thread", {
      action: "resolved",
      installation: { id: 9 },
      repository: repoWithId,
      pull_request: { number: 7, author_association: prAssociation },
      ...(sender !== undefined ? { sender } : {}),
      thread: { node_id: "PRRT_1", comments: [{ id: 99 }] },
    });
  }

  function repoCommentEvent(body: string, association: string | null) {
    return parseGithubPayload("issue_comment", {
      action: "created",
      installation: { id: 9 },
      repository: repoWithId,
      issue: { number: 7, pull_request: {} },
      comment: {
        id: 100,
        user: { id: 7, login: "alice", type: "User" },
        author_association: association,
        body,
      },
    });
  }

  it("authorizes pull_request_review_thread on the sender, never the PR author", () => {
    const event = threadEvent("OWNER", { id: 7, login: "outsider", type: "User" });
    expect(toIntakeCommand(cfg, threadHeaders, event, bot)).toMatchObject({
      kind: "ignored",
      decision: "ignored_unauthorized_slash",
    });

    const maintainer = threadEvent("NONE", { id: 7, login: "maintainer", type: "User" });
    expect(
      toIntakeCommand(cfg, threadHeaders, maintainer, bot, { senderPermission: "maintain" }),
    ).toMatchObject({
      kind: "verification_reply",
      repoId: 4242,
      triggerKind: "thread_resolved",
      targetThreadCommentId: 99,
    });

    expect(
      toIntakeCommand(cfg, threadHeaders, maintainer, bot, { senderPermission: "read" }),
    ).toMatchObject({ kind: "ignored", decision: "ignored_unauthorized_slash" });
  });

  it("denies read-only members and allows writers for commands and approvals", () => {
    const slash = repoCommentEvent("/review", "MEMBER");
    expect(
      toIntakeCommand(cfg, { ...threadHeaders, event: "issue_comment" }, slash, bot, {
        commentPermission: "read",
      }),
    ).toMatchObject({ kind: "ignored", decision: "ignored_unauthorized_slash" });

    const outerWriter = repoCommentEvent("/review", "NONE");
    expect(
      toIntakeCommand(cfg, { ...threadHeaders, event: "issue_comment" }, outerWriter, bot, {
        commentPermission: "write",
      }),
    ).toMatchObject({ kind: "slash", input: { command: "review", repoId: 4242 } });

    const approvalCfg = makeTestConfig({ features: { review: "approval" } });
    const review = parseGithubPayload("pull_request_review", {
      action: "submitted",
      installation: { id: 9 },
      repository: repoWithId,
      pull_request: { number: 7, head: { sha: "a".repeat(40) } },
      review: {
        id: 5,
        state: "approved",
        user: { id: 7, login: "maintainer", type: "User" },
        author_association: "NONE",
      },
    });
    expect(
      toIntakeCommand(
        approvalCfg,
        { ...threadHeaders, event: "pull_request_review" },
        review,
        bot,
        {
          reviewPermission: "maintain",
        },
      ),
    ).toMatchObject({
      kind: "review_approved",
      signal: { ref: { repoId: 4242, headSha: "a".repeat(40) } },
    });
  });

  it("thread payload sender association is used only when live permission is absent", () => {
    const event = threadEvent("NONE", {
      id: 7,
      login: "collaborator",
      type: "User",
      author_association: "COLLABORATOR",
    });
    expect(toIntakeCommand(cfg, threadHeaders, event, bot)).toMatchObject({
      kind: "verification_reply",
      repoId: 4242,
    });
  });

  it("resolveIntakeCommand resolves the acting sender permission asynchronously", async () => {
    const fetcher: CollaboratorPermissionFetcher = vi.fn(async (request) => {
      if (request.username === "maintainer") return { permission: "write", role_name: "maintain" };
      return { permission: "read", role_name: "read" };
    });
    const resolver = createLivePermissionResolver(fetcher);
    const maintainer = threadEvent("NONE", { id: 7, login: "maintainer", type: "User" });
    await expect(
      resolveIntakeCommand(cfg, threadHeaders, maintainer, { bot, resolver }),
    ).resolves.toMatchObject({ kind: "verification_reply", repoId: 4242 });

    const outsider = threadEvent("OWNER", { id: 8, login: "outsider", type: "User" });
    await expect(
      resolveIntakeCommand(cfg, threadHeaders, outsider, { bot, resolver }),
    ).resolves.toMatchObject({ kind: "ignored", decision: "ignored_unauthorized_slash" });
    expect(fetcher).toHaveBeenCalled();
  });
});
