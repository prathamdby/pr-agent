import * as v from "valibot";
import { describe, expect, it } from "vitest";
import {
  checkRunWebhookSchema,
  checkSuiteWebhookSchema,
  issueCommentWebhookSchema,
  pullRequestReviewCommentWebhookSchema,
  pullRequestReviewThreadWebhookSchema,
  pullRequestReviewWebhookSchema,
  pullRequestWebhookSchema,
  statusWebhookSchema,
  workflowRunWebhookSchema,
} from "../src/webhook/payloads.ts";

const SHA = "a".repeat(40);
const INSTALLATION = { id: 9 };
const REPOSITORY = { id: 100, owner: { login: "acme" }, name: "app", size: 0 };

function pullRequestPayload(overrides: Record<string, unknown> = {}) {
  return {
    action: "opened",
    installation: INSTALLATION,
    repository: REPOSITORY,
    pull_request: { number: 7, head: { sha: SHA } },
    ...overrides,
  };
}

function issueCommentPayload(overrides: Record<string, unknown> = {}) {
  return {
    action: "created",
    installation: INSTALLATION,
    repository: REPOSITORY,
    issue: { number: 7, pull_request: {} },
    comment: {
      id: 100,
      user: { id: 15, login: "alice", type: "User" },
      body: "/ask why?",
    },
    ...overrides,
  };
}

describe("webhook commit SHA validation", () => {
  it("accepts 40-character hexadecimal SHAs and rejects malformed values", () => {
    expect(v.parse(pullRequestWebhookSchema, pullRequestPayload()).pull_request.head.sha).toBe(SHA);
    expect(
      v.parse(pullRequestWebhookSchema, pullRequestPayload({ before: "A".repeat(40) })).before,
    ).toBe("A".repeat(40));
    for (const bad of ["a".repeat(39), "a".repeat(41), "g".repeat(40), "", "abc123"]) {
      expect(() =>
        v.parse(
          pullRequestWebhookSchema,
          pullRequestPayload({
            pull_request: { number: 7, head: { sha: bad } },
          }),
        ),
      ).toThrow();
    }
    expect(() =>
      v.parse(pullRequestWebhookSchema, pullRequestPayload({ before: "short" })),
    ).toThrow();
  });

  it("validates CI and status SHAs", () => {
    expect(
      v.parse(workflowRunWebhookSchema, {
        action: "completed",
        installation: INSTALLATION,
        repository: REPOSITORY,
        workflow_run: {
          id: 55,
          head_sha: SHA,
          status: "completed",
          conclusion: "success",
          pull_requests: [{ number: 7, head: { sha: SHA } }],
        },
      }).workflow_run.head_sha,
    ).toBe(SHA);
    expect(() =>
      v.parse(workflowRunWebhookSchema, {
        action: "completed",
        installation: INSTALLATION,
        repository: REPOSITORY,
        workflow_run: {
          id: 55,
          head_sha: "abc",
          status: "completed",
          conclusion: "success",
        },
      }),
    ).toThrow();
    expect(() =>
      v.parse(checkSuiteWebhookSchema, {
        action: "completed",
        installation: INSTALLATION,
        repository: REPOSITORY,
        check_suite: { id: 55, head_sha: "abc", status: "completed", conclusion: "success" },
      }),
    ).toThrow();
    expect(() =>
      v.parse(checkRunWebhookSchema, {
        action: "completed",
        installation: INSTALLATION,
        repository: REPOSITORY,
        check_run: {
          id: 55,
          head_sha: "abc",
          status: "completed",
          conclusion: "success",
          name: "build",
        },
      }),
    ).toThrow();
    expect(() =>
      v.parse(statusWebhookSchema, {
        sha: "abc",
        state: "success",
        context: "ci",
        installation: INSTALLATION,
        repository: REPOSITORY,
      }),
    ).toThrow();
    expect(() =>
      v.parse(statusWebhookSchema, {
        sha: SHA,
        state: "success",
        context: "ci",
        installation: INSTALLATION,
        repository: REPOSITORY,
      }),
    ).not.toThrow();
    expect(() =>
      v.parse(pullRequestReviewWebhookSchema, {
        action: "submitted",
        installation: INSTALLATION,
        repository: REPOSITORY,
        pull_request: { number: 7, head: { sha: "abc" } },
        review: {
          id: 1,
          state: "approved",
          user: { id: 7, login: "alice", type: "User" },
          author_association: "MEMBER",
        },
      }),
    ).toThrow();
  });
});

describe("webhook identity validation", () => {
  it("accepts valid GitHub logins and bot logins", () => {
    for (const login of ["a", "octocat", "pr-agent", "pr-agent[bot]", "a".repeat(39)]) {
      expect(() =>
        v.parse(
          issueCommentWebhookSchema,
          issueCommentPayload({
            comment: { id: 100, user: { id: 15, login, type: "User" }, body: "/ask" },
          }),
        ),
      ).not.toThrow();
    }
  });

  it("rejects invalid GitHub logins and repository owners", () => {
    for (const login of [
      "",
      "-start",
      "end-",
      "bad--name",
      "bad login",
      "bad/name",
      "a".repeat(40),
    ]) {
      expect(() =>
        v.parse(
          issueCommentWebhookSchema,
          issueCommentPayload({
            comment: { id: 100, user: { id: 15, login, type: "User" }, body: "/ask" },
          }),
        ),
      ).toThrow();
      expect(() =>
        v.parse(
          pullRequestWebhookSchema,
          pullRequestPayload({ repository: { id: 100, owner: { login }, name: "app" } }),
        ),
      ).toThrow();
    }
  });

  it("requires positive safe integer repository.id", () => {
    expect(() =>
      v.parse(
        pullRequestWebhookSchema,
        pullRequestPayload({ repository: { owner: { login: "acme" }, name: "app" } }),
      ),
    ).toThrow();
    for (const id of [0, -1, 1.5, "100", null]) {
      expect(() =>
        v.parse(
          pullRequestWebhookSchema,
          pullRequestPayload({ repository: { id, owner: { login: "acme" }, name: "app" } }),
        ),
      ).toThrow();
    }
  });

  it("validates repository names", () => {
    for (const name of ["r", "repo.name_1-x", "a".repeat(100)]) {
      expect(() =>
        v.parse(
          pullRequestWebhookSchema,
          pullRequestPayload({ repository: { id: 100, owner: { login: "acme" }, name } }),
        ),
      ).not.toThrow();
    }
    for (const name of ["", ".", "..", "bad/name", "bad name", "a".repeat(101)]) {
      expect(() =>
        v.parse(
          pullRequestWebhookSchema,
          pullRequestPayload({ repository: { id: 100, owner: { login: "acme" }, name } }),
        ),
      ).toThrow();
    }
  });

  it("requires non-negative finite repository sizes", () => {
    for (const size of [0, 1, 1234.5]) {
      expect(
        v.parse(
          pullRequestWebhookSchema,
          pullRequestPayload({
            repository: { id: 100, owner: { login: "acme" }, name: "app", size },
          }),
        ).repository.size,
      ).toBe(size);
    }
    for (const size of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        v.parse(
          pullRequestWebhookSchema,
          pullRequestPayload({
            repository: { id: 100, owner: { login: "acme" }, name: "app", size },
          }),
        ),
      ).toThrow();
    }
    expect(() =>
      v.parse(
        pullRequestWebhookSchema,
        pullRequestPayload({
          repository: { id: 100, owner: { login: "acme" }, name: "app", size: "10" },
        }),
      ),
    ).toThrow();
  });

  it("rejects empty actor types across actor-bearing schemas", () => {
    for (const type of ["", "   "]) {
      expect(() =>
        v.parse(
          issueCommentWebhookSchema,
          issueCommentPayload({
            comment: { id: 100, user: { id: 15, login: "alice", type }, body: "/ask" },
          }),
        ),
      ).toThrow();
      expect(() =>
        v.parse(pullRequestReviewCommentWebhookSchema, {
          action: "created",
          installation: INSTALLATION,
          repository: REPOSITORY,
          pull_request: { number: 7 },
          comment: {
            id: 100,
            user: { id: 15, login: "alice", type },
            body: "note",
            path: "src/a.ts",
            line: 4,
            side: "RIGHT",
          },
        }),
      ).toThrow();
      expect(() =>
        v.parse(pullRequestReviewThreadWebhookSchema, {
          action: "resolved",
          installation: INSTALLATION,
          repository: REPOSITORY,
          pull_request: { number: 7 },
          sender: { id: 15, login: "alice", type },
          thread: { comments: [{ id: 100 }] },
        }),
      ).toThrow();
      expect(() =>
        v.parse(pullRequestReviewWebhookSchema, {
          action: "submitted",
          installation: INSTALLATION,
          repository: REPOSITORY,
          pull_request: { number: 7, head: { sha: SHA } },
          review: {
            id: 1,
            state: "approved",
            user: { id: 7, login: "alice", type },
            author_association: "MEMBER",
          },
        }),
      ).toThrow();
    }
  });

  it("allows missing actor types and nullish logins where GitHub omits them", () => {
    expect(() =>
      v.parse(
        issueCommentWebhookSchema,
        issueCommentPayload({
          comment: { id: 100, user: { id: 15, login: null }, body: "/ask" },
        }),
      ),
    ).not.toThrow();
    expect(() =>
      v.parse(pullRequestReviewThreadWebhookSchema, {
        action: "resolved",
        installation: INSTALLATION,
        repository: REPOSITORY,
        pull_request: { number: 7 },
        sender: { id: 15, login: "alice", type: "User" },
        thread: { comments: [{ id: 100 }] },
      }),
    ).not.toThrow();
  });
});
