import { describe, expect, it, vi } from "vitest";
import { toIntakeCommand } from "../src/webhook/intakeCommand.ts";
import { makeTestConfig } from "./helpers/config.ts";
import { IGNORED_BOT_SLASH_COMMAND, IGNORED_UNAUTHORIZED_SLASH } from "../src/settings/index.ts";
import {
  evaluateTrivialChangeExemption,
  isDocsOnlyPath,
} from "../src/review/run/reviewRunSetup.ts";
import {
  VerificationPayloadSchema,
  validateVerificationVerdicts,
} from "../src/review/verificationSchema.ts";
import { publishVerification } from "../src/agent/verification/publishVerification.ts";
import { createFakePrSurface } from "./helpers/fakePrSurface.ts";
import type { Pool } from "pg";
import * as v from "valibot";

const HEADERS = {
  delivery: "del-wave0-1",
  event: "pull_request_review_comment",
  signature: "sha256=test",
  receivedAt: "2026-01-01T00:00:00Z",
  rawBody: Buffer.from("{}"),
} as const;

const BOT = {
  userId: 999,
  login: "pr-agent[bot]",
  slug: "pr-agent",
} as const;

describe("Wave 0 P0 containment regressions", () => {
  it("P0-02: blocks unauthenticated and bot verification thread replies", () => {
    const cfg = makeTestConfig({ features: { verification: "auto" } });
    const baseEvent = {
      name: "pull_request_review_comment" as const,
      data: {
        action: "created",
        installation: { id: 1 },
        repository: { id: 100, name: "repo", owner: { login: "org" } },
        pull_request: { number: 10 },
        comment: {
          id: 500,
          in_reply_to_id: 100,
          body: "I fixed this already",
          author_association: "NONE",
          user: { id: 42, login: "outsider", type: "User" },
        },
      },
    };

    const unauth = toIntakeCommand(cfg, HEADERS, baseEvent, BOT);
    expect(unauth).toEqual({
      kind: "ignored",
      headers: HEADERS,
      decision: IGNORED_UNAUTHORIZED_SLASH,
    });

    const botReply = toIntakeCommand(
      cfg,
      HEADERS,
      {
        ...baseEvent,
        data: {
          ...baseEvent.data,
          comment: {
            ...baseEvent.data.comment,
            author_association: "COLLABORATOR",
            user: { id: 43, login: "other[bot]", type: "Bot" },
          },
        },
      },
      BOT,
    );
    expect(botReply).toEqual({
      kind: "ignored",
      headers: HEADERS,
      decision: IGNORED_BOT_SLASH_COMMAND,
    });
  });

  it("P0-02: blocks pull_request_review_thread with missing sender or unauthorized association", () => {
    const cfg = makeTestConfig({ features: { verification: "auto" } });
    const threadHeaders = { ...HEADERS, event: "pull_request_review_thread" };

    const missingSender = toIntakeCommand(
      cfg,
      threadHeaders,
      {
        name: "pull_request_review_thread",
        data: {
          action: "resolved",
          installation: { id: 1 },
          repository: { id: 100, name: "repo", owner: { login: "org" } },
          pull_request: { number: 10, author_association: "MEMBER" },
          thread: { node_id: "T_1", comments: [{ id: 100 }] },
        },
      },
      BOT,
    );
    expect(missingSender).toEqual({
      kind: "ignored",
      headers: threadHeaders,
      decision: IGNORED_UNAUTHORIZED_SLASH,
    });

    const unauthThread = toIntakeCommand(
      cfg,
      threadHeaders,
      {
        name: "pull_request_review_thread",
        data: {
          action: "resolved",
          installation: { id: 1 },
          repository: { id: 100, name: "repo", owner: { login: "org" } },
          pull_request: { number: 10, author_association: "FIRST_TIME_CONTRIBUTOR" },
          sender: { id: 42, login: "outsider", type: "User" },
          thread: { node_id: "T_1", comments: [{ id: 100 }] },
        },
      },
      BOT,
    );
    expect(unauthThread).toEqual({
      kind: "ignored",
      headers: threadHeaders,
      decision: IGNORED_UNAUTHORIZED_SLASH,
    });
  });

  it("P0-03: rejects non-root README, .github/**, .mdx, and renamed/removed files in docs-only gate", () => {
    expect(isDocsOnlyPath("packages/api/README.md")).toBe(false);
    expect(isDocsOnlyPath(".github/CONTRIBUTING.md")).toBe(false);
    expect(isDocsOnlyPath("docs/guide.mdx")).toBe(false);
    expect(
      evaluateTrivialChangeExemption({
        files: [{ filename: "README.md", status: "renamed", previousFilename: "src/auth.ts" }],
        truncated: false,
      }),
    ).toEqual({ exempt: false, reason: "not_docs_only" });
  });

  it("P1-04: disables autonomous already-resolved finding closure in schema and publisher", async () => {
    const payload = v.parse(VerificationPayloadSchema, {
      verdicts: [
        {
          verdict: "already-resolved",
          threadRootCommentId: 100,
          evidence: "looks gone",
        },
      ],
    });
    const issues = validateVerificationVerdicts({
      payload,
      inventory: [{ threadRootCommentId: 100, hasAuthorizedMaintainerDecision: false }],
      pushedShas: ["abcdef1"],
    });
    expect(issues.some((i) => i.includes("already-resolved"))).toBe(true);

    const fake = createFakePrSurface({ owner: "org", repo: "repo", prNumber: 10 });
    const pool = { query: vi.fn().mockResolvedValue({ rows: [] }) } as unknown as Pool;
    const result = await publishVerification({
      pool,
      prSurface: fake.surface,
      installationId: 1,
      owner: "org",
      repo: "repo",
      prNumber: 10,
      workItemId: "wi-verify-1",
      resourceKey: "org/repo#10",
      headSha: "a".repeat(40),
      leaseEpoch: null,
      payload,
      inventory: [
        {
          rootCommentId: 100,
          lens: "review",
          path: "src/a.ts",
          line: 1,
          severity: "P1",
          titleSnippet: "P1 · bug",
          humanReplies: [],
          threadUrl: "https://example.test/100",
        },
      ],
      resolutionByRootCommentId: new Map([
        [100, { rootCommentId: 100, threadNodeId: "T_100", isResolved: false }],
      ]),
      policyResult: { kind: "absent" },
      changedFilePaths: ["src/a.ts"],
      changedFilePathsTruncated: false,
    });

    expect(result.degradation).toEqual([]);
    expect(fake.controls.events.filter((e) => e.kind === "resolveInlineReviewThread")).toHaveLength(
      0,
    );
    expect(fake.controls.events.filter((e) => e.kind === "replyAt")).toHaveLength(0);
  });
});
