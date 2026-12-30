import * as v from "valibot";
import { describe, expect, it } from "vitest";
import {
  VerificationPayloadSchema,
  validateVerificationVerdicts,
} from "../src/review/verificationSchema.ts";

const PUSHED_SHA = "abcdef1234567890abcdef1234567890abcdef12";
const UNKNOWN_SHA = "deadbeef1234567890abcdef1234567890abcdef";

describe("verification schema", () => {
  it("rejects autonomous already-resolved verdicts", () => {
    const payload = v.parse(VerificationPayloadSchema, {
      verdicts: [
        {
          verdict: "already-resolved",
          threadRootCommentId: 1,
          evidence: "looks fixed without commit",
        },
      ],
    });
    const issues = validateVerificationVerdicts({
      payload,
      inventory: [{ threadRootCommentId: 1, hasAuthorizedMaintainerDecision: false }],
      pushedShas: [PUSHED_SHA],
    });
    expect(issues).toContain(
      "already-resolved verdict for 1 is disabled; cite a pushed commit with fixed or use skipped/dismissed",
    );
  });

  it("accepts one verdict per inventory thread with exact 40-char pushed shas", () => {
    const payload = v.parse(VerificationPayloadSchema, {
      verdicts: [
        {
          verdict: "fixed",
          threadRootCommentId: 1,
          commitSha: PUSHED_SHA,
          evidence: "user fixed it",
        },
        {
          verdict: "skipped",
          threadRootCommentId: 2,
          reason: "still open",
        },
      ],
    });

    expect(
      validateVerificationVerdicts({
        payload,
        inventory: [
          { threadRootCommentId: 1, hasAuthorizedMaintainerDecision: false },
          { threadRootCommentId: 2, hasAuthorizedMaintainerDecision: false },
        ],
        pushedShas: [PUSHED_SHA],
      }),
    ).toEqual([]);
  });

  it("rejects hallucinated ids, unknown commits, missing verdicts, and dismissed without authorization", () => {
    const payload = v.parse(VerificationPayloadSchema, {
      verdicts: [
        {
          verdict: "fixed",
          threadRootCommentId: 1,
          commitSha: UNKNOWN_SHA,
          evidence: "changed",
        },
        {
          verdict: "dismissed",
          threadRootCommentId: 3,
          evidence: "no reply exists",
        },
      ],
    });

    expect(
      validateVerificationVerdicts({
        payload,
        inventory: [
          { threadRootCommentId: 1, hasAuthorizedMaintainerDecision: false },
          { threadRootCommentId: 2, hasAuthorizedMaintainerDecision: false },
          { threadRootCommentId: 3, hasAuthorizedMaintainerDecision: false },
        ],
        pushedShas: [PUSHED_SHA],
      }),
    ).toEqual([
      "fixed verdict for 1 references an unknown commit; cite an exact 40-char pushed commit SHA from the request",
      "dismissed verdict for 3 requires an explicit authorized /dismiss decision",
      "threadRootCommentId 2 is missing a verdict",
    ]);
  });

  it("rejects objection decisions that disagree with the inventory", () => {
    const candidate = {
      commentId: 50,
      createdAt: "2026-01-01T14:32:47Z",
      updatedAt: "2026-01-01T14:32:47Z",
      authorUserId: 10,
      association: "NONE" as const,
      authorized: false,
      body: "This finding is wrong.",
    };
    const holdOnFixed = v.parse(VerificationPayloadSchema, {
      verdicts: [
        {
          verdict: "fixed",
          threadRootCommentId: 1,
          commitSha: PUSHED_SHA,
          evidence: "guarded",
        },
      ],
      objectionDecisions: [
        {
          decision: "hold",
          commentId: 50,
          updatedAt: candidate.updatedAt,
          body: "The race remains.",
        },
      ],
    });
    expect(
      validateVerificationVerdicts({
        payload: holdOnFixed,
        inventory: [
          {
            threadRootCommentId: 1,
            hasAuthorizedMaintainerDecision: false,
            objections: [candidate],
          },
        ],
        pushedShas: [PUSHED_SHA],
      }),
    ).toContain("hold for 50 requires a skipped verdict");

    const unauthorizedDismiss = v.parse(VerificationPayloadSchema, {
      verdicts: [{ verdict: "dismissed", threadRootCommentId: 1, evidence: "intentional" }],
      objectionDecisions: [
        {
          decision: "concede",
          commentId: 50,
          updatedAt: candidate.updatedAt,
          body: "Agreed, this is intentional.",
        },
      ],
    });
    expect(
      validateVerificationVerdicts({
        payload: unauthorizedDismiss,
        inventory: [
          {
            threadRootCommentId: 1,
            hasAuthorizedMaintainerDecision: true,
            objections: [candidate],
          },
        ],
        pushedShas: [],
      }),
    ).toContain(
      "concede for 50 cannot dismiss without that candidate's explicit authorized /dismiss decision",
    );

    const stale = v.parse(VerificationPayloadSchema, {
      verdicts: [{ verdict: "skipped", threadRootCommentId: 1, reason: "still open" }],
      objectionDecisions: [
        {
          decision: "hold",
          commentId: 50,
          updatedAt: "2026-01-01T16:00:00Z",
          body: "Still open.",
        },
      ],
    });
    expect(
      validateVerificationVerdicts({
        payload: stale,
        inventory: [
          {
            threadRootCommentId: 1,
            hasAuthorizedMaintainerDecision: false,
            objections: [candidate],
          },
        ],
        pushedShas: [],
      }),
    ).toContain("objection 50 updatedAt does not match the candidate");

    const duplicate = v.parse(VerificationPayloadSchema, {
      verdicts: [{ verdict: "skipped", threadRootCommentId: 1, reason: "still open" }],
      objectionDecisions: [
        {
          decision: "hold",
          commentId: 50,
          updatedAt: candidate.updatedAt,
          body: "First.",
        },
        {
          decision: "not_objection",
          commentId: 50,
          updatedAt: candidate.updatedAt,
          reason: "Second.",
        },
      ],
    });
    expect(
      validateVerificationVerdicts({
        payload: duplicate,
        inventory: [
          {
            threadRootCommentId: 1,
            hasAuthorizedMaintainerDecision: false,
            objections: [candidate],
          },
        ],
        pushedShas: [],
      }),
    ).toContain("objection 50 has more than one decision");

    const missing = v.parse(VerificationPayloadSchema, {
      verdicts: [{ verdict: "skipped", threadRootCommentId: 1, reason: "still open" }],
    });
    expect(
      validateVerificationVerdicts({
        payload: missing,
        inventory: [
          {
            threadRootCommentId: 1,
            hasAuthorizedMaintainerDecision: false,
            objections: [candidate],
          },
        ],
        pushedShas: [],
      }),
    ).toContain("objection 50 is missing a decision");

    const unknown = v.parse(VerificationPayloadSchema, {
      verdicts: [{ verdict: "skipped", threadRootCommentId: 1, reason: "still open" }],
      objectionDecisions: [
        {
          decision: "hold",
          commentId: 99,
          updatedAt: candidate.updatedAt,
          body: "Unknown thread.",
        },
        {
          decision: "hold",
          commentId: 50,
          updatedAt: candidate.updatedAt,
          body: "Known thread.",
        },
      ],
    });
    expect(
      validateVerificationVerdicts({
        payload: unknown,
        inventory: [
          {
            threadRootCommentId: 1,
            hasAuthorizedMaintainerDecision: false,
            objections: [candidate],
          },
        ],
        pushedShas: [],
      }),
    ).toContain("objection 99 is not in the verification inventory");
  });

  it("rejects short SHA prefixes and requires exact 40-char lowercase hex SHA", () => {
    const parsedShort = v.safeParse(VerificationPayloadSchema, {
      verdicts: [
        {
          verdict: "fixed",
          threadRootCommentId: 1,
          commitSha: "abcdef1",
          evidence: "user fixed it",
        },
      ],
    });
    expect(parsedShort.success).toBe(false);

    const issues = validateVerificationVerdicts({
      payload: {
        verdicts: [
          {
            verdict: "fixed",
            threadRootCommentId: 1,
            commitSha: "abcdef1",
            evidence: "user fixed it",
          },
        ],
      },
      inventory: [{ threadRootCommentId: 1, hasAuthorizedMaintainerDecision: false }],
      pushedShas: [PUSHED_SHA],
    });
    expect(issues).toEqual([
      "fixed verdict for 1 references an unknown commit; cite an exact 40-char pushed commit SHA from the request",
    ]);
  });

  it("verifies via commit diff metadata that a fixed commit modifies the finding file and anchored hunk", () => {
    const payload = v.parse(VerificationPayloadSchema, {
      verdicts: [
        {
          verdict: "fixed",
          threadRootCommentId: 1,
          commitSha: PUSHED_SHA,
          evidence: "fixed auth guard",
        },
      ],
    });
    const inventory = [
      {
        threadRootCommentId: 1,
        path: "src/auth.ts",
        line: 25,
        hasAuthorizedMaintainerDecision: false,
      },
    ];

    expect(
      validateVerificationVerdicts({
        payload,
        inventory,
        pushedShas: [PUSHED_SHA],
        commitDiffsBySha: new Map([
          [PUSHED_SHA, { files: [{ path: "README.md", hunks: [[1, 5]] }] }],
        ]),
      }),
    ).toEqual([`fixed verdict for 1 cites commit ${PUSHED_SHA} which does not modify src/auth.ts`]);

    expect(
      validateVerificationVerdicts({
        payload,
        inventory,
        pushedShas: [PUSHED_SHA],
        commitDiffsBySha: new Map([
          [PUSHED_SHA, { files: [{ path: "src/auth.ts", hunks: [[200, 210]] }] }],
        ]),
      }),
    ).toEqual([
      `fixed verdict for 1 cites commit ${PUSHED_SHA} which does not modify the anchored hunk around src/auth.ts:25`,
    ]);

    expect(
      validateVerificationVerdicts({
        payload,
        inventory,
        pushedShas: [PUSHED_SHA],
        commitDiffsBySha: new Map([
          [PUSHED_SHA, { files: [{ path: "src/auth.ts", hunks: [[20, 30]] }] }],
        ]),
      }),
    ).toEqual([]);
  });
});
