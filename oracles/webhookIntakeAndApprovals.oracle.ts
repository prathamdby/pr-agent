/**
 * A webhook must not create work twice, and a push is not approval for a
 * fork. A signature authenticates the original bytes, not their parsed JSON.
 *
 * ```ts
 * verifyGithubWebhookSignature(key, originalBytes, signedHeader) // → true
 * verifyGithubWebhookSignature(key, changedBytes, signedHeader) // → false
 * parseSlashCommand("> /review") // → null
 * await runDelivery(db, queue, config, repeatedDelivery, log) // → no new work or enqueue
 * await reviewPushAdmitted(client, awaitingFork) // → false until admitted
 * ```
 *
 * For every modeled slash history, one delivery creates work at most once;
 * distinct commands for a still-active verification acknowledge without
 * creating duplicate work. Authority: AGENTS.md and docs/features.md.
 * For every modeled fork history, the waiting record follows the newest
 * push, and only an allowed approval admits a review. Authority:
 * docs/features.md, What runs on its own, and PR #742's admission regression.
 * For every signed fixture, only the exact signature for the original bytes
 * and secret is accepted, using the constant-time comparison primitive
 * for well-formed digests. Authority: GitHub webhook signature contract.
 * For every generated comment and author association, only actual command
 * positions and allowed associations are admitted. Authority:
 * docs/features.md, Commands; test/parseAskQuestion.test.ts.
 * For every modeled Markdown quote or code fence, a displayed bot mention
 * does not start an ask, but a direct mention outside the example does.
 * Authority: Lane 2 excludes fenced and quoted text from command intake.
 *
 * A ledger of accepted delivery IDs and a three-state approval model
 * predict each event; the driver reads real migrated rows and queue
 * admissions after each action. The lexical models describe inputs by their
 * meaning before rendering them; they do not parse with production.
 * Limits: no live GitHub, no PostgreSQL multi-client isolation, no
 * pg-boss worker processing, and no measurement of native crypto timing.
 */

import crypto from "node:crypto";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import type { Pool } from "pg";
import type { PgBoss } from "pg-boss";
import { vi } from "vitest";
import { runDelivery, type IntakeCommand } from "../src/agentWork/intake/delivery.ts";
import {
  approveAwaiting,
  canPublishApprovalNotice,
  reviewPushAdmitted,
} from "../src/agentWork/intake/reviewApprovals.ts";
import type { PrRef } from "../src/agentWork/types.ts";
import { parseAskQuestion } from "../src/commands/parseAskQuestion.ts";
import { commentMentionsBot, stripBotMentions } from "../src/commands/parseBotMention.ts";
import {
  isReviewForceCommand,
  parseSlashCommand,
  parseTriageCommand,
} from "../src/commands/parseSlashCommand.ts";
import { isSlashAssociationAllowed, reviewAuthorTrust } from "../src/commands/slashAssociation.ts";
import { createOperationLogger } from "../src/evlog.ts";
import type { Features } from "../src/settings/index.ts";
import { verifyGithubWebhookSignature } from "../src/webhook/verifySignature.ts";
import { inOracleDatabase } from "./oracleDatabase.ts";

const features: Features = {
  review: "approval",
  reviewCadence: "every_push",
  describe: "off",
  verification: "manual",
  ask: "off",
  triage: "off",
  reviewLabels: "off",
  commitStatus: false,
  titleRewrite: false,
};

function queueRecorder() {
  const admissions: string[] = [];
  const boss = {
    async send(_queue: string, data: { kind: string }) {
      admissions.push(data.kind);
      return `job-${admissions.length}`;
    },
    async sendDebounced() {
      return "ci-job";
    },
  } as unknown as PgBoss;
  return { boss, admissions };
}

function headers(delivery: string, body: string, event: string) {
  return { delivery, event, rawBody: Buffer.from(body) };
}

function logger() {
  return createOperationLogger({ method: "POST", path: "/webhook" });
}

function deliveryFault(error: unknown) {
  return error instanceof Error ? error.name : "unknown failure";
}

const slashModes = [
  "same ID new body",
  "same body new ID",
  "active conflict",
  "completed then retry",
  "disabled",
] as const;
const slashArbitrary = fc.record({
  mode: fc.constantFrom(...slashModes),
  number: fc.integer({ min: 1, max: 50 }),
  extra: fc.array(fc.integer({ min: 0, max: 3 }), { maxLength: 3 }),
});
type SlashHistory = ReturnType<typeof slashArbitrary.generate>["value"];
type SlashStep = { id: number; body: number } | "complete";

function slashSteps({ mode, extra }: SlashHistory) {
  const first = { id: 1, body: 1 };
  let second: SlashStep[];
  switch (mode) {
    case "same ID new body":
      second = [{ id: 1, body: 2 }];
      break;
    case "same body new ID":
      second = [{ id: 2, body: 1 }];
      break;
    case "active conflict":
      second = [{ id: 2, body: 2 }];
      break;
    case "completed then retry":
      second = ["complete", first, { id: 2, body: 2 }];
      break;
    case "disabled":
      second = [first, { id: 2, body: 2 }];
      break;
  }
  return [first, ...second, ...extra.map((value, index) => ({ id: value + 1, body: index + 3 }))];
}

const deliveryLaw = "accepted delivery and active slash work are unique";
oracleProperty({
  id: "intake-slash-delivery",
  owns: [
    "src/agentWork/intake/delivery.ts#insertWebhookEvent",
    "src/agentWork/intake/delivery.ts#runDelivery",
    "src/agentWork/intake/slashIntake.ts#applySlashCommandIntake",
    "src/agentWork/intake/slashIntake.ts#handleSlashVerify",
    "src/agentWork/intake/workItemRepository.ts#createVerificationWorkItem",
  ],
  law: {
    statement:
      "For every verification slash history, duplicates do not dispatch again, a still-active item blocks a fresh command, and an off feature never creates work.",
    authority:
      "AGENTS.md acceptance rule, docs/features.md Commands and off behavior, and test/integration/webhookDedupe.integration.test.ts.",
    limits:
      "One PR and the /verify command; completion is seeded as an external worker fact; no concurrent transactions.",
  },
  histories: {
    arbitrary: slashArbitrary,
    runs: 12,
    fixedSeeds: [725443],
    bases: 1,
    states: slashModes,
    constructed: slashModes.map((mode) => ({
      name: mode,
      enters: [mode],
      build: (base: SlashHistory) => ({ ...base, mode }),
    })),
  },
  model: (history) => {
    const accepted = new Map<number, number>();
    const eventBodies = new Set<number>();
    const work: Array<"queued" | "completed"> = [];
    const duplicates: string[] = [];
    return slashSteps(history).map((step) => {
      const jobs: string[] = [];
      if (step === "complete") {
        for (let index = 0; index < work.length; index++) work[index] = "completed";
      } else if (accepted.has(step.id)) {
        duplicates.push("delivery_key");
      } else if (eventBodies.has(step.body)) {
        duplicates.push("body_replay");
      } else {
        accepted.set(step.id, step.body);
        eventBodies.add(step.body);
        jobs.push("ack");
        if (history.mode !== "disabled" && !work.includes("queued")) {
          work.push("queued");
          jobs.push("verification");
        }
      }
      return {
        accepted: [...accepted.keys()].toSorted((a, b) => a - b).map(String),
        work: work.toSorted(),
        duplicates: duplicates.toSorted(),
        jobs,
        fault: null,
      };
    });
  },
  driver: async (history, observe) => {
    await inOracleDatabase(async (db) => {
      const { boss, admissions } = queueRecorder();
      const cfg = {
        features: { ...features, verification: history.mode === "disabled" ? "off" : "manual" },
      } as const;
      const log = logger();
      for (const [index, step] of slashSteps(history).entries()) {
        const priorJobs = admissions.length;
        let fault: string | null = null;
        if (step === "complete") {
          await db.query(
            "UPDATE agent_work_items SET status='completed' WHERE type='verification'",
          );
        } else {
          fault = await runDelivery(
            db,
            boss,
            cfg,
            {
              kind: "slash",
              input: {
                headers: headers(
                  String(step.id),
                  JSON.stringify({ sample: step.body }),
                  "issue_comment",
                ),
                owner: "oracle",
                repo: "intake",
                installationId: 1,
                prNumber: history.number,
                commentId: step.body,
                commenterId: 1,
                body: "/verify",
                command: "verify",
                replyTarget: { kind: "prConversation", prNumber: history.number },
              },
            },
            log,
          ).then(() => null, deliveryFault);
        }
        const [stored, items, evidence] = await Promise.all([
          db.query<{ delivery_id: string }>(
            "SELECT delivery_id FROM webhook_events ORDER BY delivery_id",
          ),
          db.query<{ status: string }>(
            "SELECT status FROM agent_work_items WHERE type='verification' ORDER BY status",
          ),
          db.query<{ dedupe_reason: string }>(
            "SELECT dedupe_reason FROM webhook_delivery_duplicates ORDER BY dedupe_reason",
          ),
        ]);
        observe("step", {
          accepted: stored.rows.map((row) => row.delivery_id),
          work: items.rows.map((row) => row.status),
          duplicates: evidence.rows.map((row) => row.dedupe_reason),
          jobs: admissions.slice(priorJobs),
          fault,
        });
        if (index === 1 && history.mode !== "completed then retry") observe("reach", history.mode);
        if (index === 3 && step !== "complete" && history.mode === "completed then retry")
          observe("reach", history.mode);
      }
    });
  },
  check: (_history, trace, expected) =>
    differs(
      "step",
      deliveryLaw,
      trace.filter((entry) => entry.checkpoint === "step").map((entry) => entry.value),
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: "a duplicate delivery sends another job",
      history: { constructed: "same ID new body" },
      law: deliveryLaw,
      corrupt: (trace) =>
        trace.map((entry, index) =>
          index === 1
            ? { ...entry, value: { ...(entry.value as object), jobs: ["verification"] } }
            : entry,
        ),
    },
  ],
});

const approvalModes = [
  "maintainer gate",
  "workflow admits",
  "withdrawn",
  "published notice",
] as const;
const approvalArbitrary = fc.record({
  mode: fc.constantFrom(...approvalModes),
  number: fc.integer({ min: 1, max: 50 }),
  salt: fc.stringMatching(/^[0-9a-f]{4}$/),
});
type ApprovalHistory = ReturnType<typeof approvalArbitrary.generate>["value"];
const approvalActions = [
  "push before open",
  "open",
  "push",
  "old workflow",
  "old approval",
  "publish",
  "close",
  "current workflow",
  "maintainer",
  "next push",
  "duplicate push",
] as const;
type ApprovalAction = (typeof approvalActions)[number];

function approvalSteps({ mode }: ApprovalHistory) {
  const actions: ApprovalAction[] = [
    "push before open",
    "open",
    "push",
    "old workflow",
    "old approval",
  ];
  if (mode === "published notice") actions.push("publish");
  if (mode === "withdrawn" || mode === "published notice") actions.push("close");
  actions.push("current workflow", "maintainer", "next push", "duplicate push");
  return actions;
}

function refs({ number, salt }: ApprovalHistory) {
  const base = { owner: "oracle", repo: "fork-review", prNumber: number, installationId: 1 };
  const ref = (digit: string) => ({ ...base, headSha: salt + digit.repeat(36) }) satisfies PrRef;
  return [ref("a"), ref("b"), ref("c")] as const;
}

const approvalLaw = "untrusted forks require current permitted approval";
oracleProperty({
  id: "intake-fork-approval",
  owns: [
    "src/agentWork/intake/delivery.ts#applyAutomatedPullRequestIntake",
    "src/agentWork/intake/delivery.ts#applyReviewApprovedIntake",
    "src/agentWork/intake/delivery.ts#everyPushReviewAdmitted",
    "src/agentWork/intake/reviewApprovals.ts#insertAwaitingApproval",
    "src/agentWork/intake/reviewApprovals.ts#moveAwaitingHead",
    "src/agentWork/intake/reviewApprovals.ts#approveAwaiting",
    "src/agentWork/intake/reviewApprovals.ts#reviewPushAdmitted",
    "src/agentWork/intake/reviewApprovals.ts#withdrawAwaiting",
    "src/agentWork/intake/reviewApprovals.ts#canPublishApprovalNotice",
  ],
  law: {
    statement:
      "For every modeled fork history, pending pushes only move the waiting head, an allowed current approval can admit once, and closed or already published notices cannot be recreated.",
    authority:
      "docs/features.md What runs on its own and Commands, and PR #742 push admission regression.",
    limits:
      "One fork per history; routing already authenticates approval actors; CI scheduling and transport are not evaluated. Constructed histories share several states, so reach counts overlap and are not a measure of breadth.",
  },
  histories: {
    arbitrary: approvalArbitrary,
    runs: 12,
    fixedSeeds: [725443],
    bases: 1,
    states: [
      ...approvalModes,
      "no approval record",
      "unadmitted push",
      "stale workflow",
      "stale approval",
      "replayed push",
    ],
    constructed: approvalModes.map((mode) => ({
      name: mode,
      enters: [
        mode,
        "no approval record",
        "unadmitted push",
        "stale workflow",
        "stale approval",
        "replayed push",
      ],
      build: (base: ApprovalHistory) => ({ ...base, mode }),
    })),
  },
  model: (history) => {
    const [original, moved] = refs(history);
    const workflow = history.mode === "workflow admits";
    let state: "awaiting" | "approved" | "withdrawn" | null = null;
    let head = original.headSha;
    let by: "workflow_run" | "pull_request_review" | null = null;
    let noticePublished = false;
    let reviewCount = 0;
    return approvalSteps(history).map((action) => {
      let newReview = false;
      if (action === "open") state = "awaiting";
      if (action === "push") head = moved.headSha;
      if (action === "publish") noticePublished = true;
      if (action === "close") state = "withdrawn";
      if (
        state === "awaiting" &&
        (action === "maintainer" || (action === "current workflow" && workflow))
      ) {
        state = "approved";
        by = action === "maintainer" ? "pull_request_review" : "workflow_run";
        newReview = true;
      }
      if (action === "next push" && state === "approved") newReview = true;
      reviewCount += Number(newReview);
      return {
        row:
          state === null
            ? null
            : { state, head_sha: head, approved_by: by, workflow_start_admits: workflow },
        admitted: state === "approved",
        awaitingNotice: state === "awaiting" && !noticePublished,
        withdrawnNotice: state === "withdrawn" && !noticePublished,
        reviewCount,
        jobs: Number(newReview),
        staleApproval: action === "old approval" ? false : null,
        fault: null,
      };
    });
  },
  driver: async (history, observe) => {
    await inOracleDatabase(async (db) => {
      const { boss, admissions } = queueRecorder();
      const [original, moved, later] = refs(history);
      const key = `${original.owner}/${original.repo}#${original.prNumber}`;
      const log = logger();
      const deliver = (command: IntakeCommand) =>
        runDelivery(db, boss, { features }, command, log).then(() => null, deliveryFault);
      for (const action of approvalSteps(history)) {
        const before = admissions.length;
        let staleApproval: boolean | null = null;
        let fault: string | null = null;
        if (action === "publish") {
          await db.query(
            `INSERT INTO publish_records (id, resource_key, review_lens, step, status)
              VALUES ($1, $2, 'review', 'progress_comment', 'completed')`,
            ["00000000-0000-4000-8000-000000000008", key],
          );
        } else if (action === "old approval") {
          const client = await db.connect();
          try {
            staleApproval =
              (await approveAwaiting(client, key, "pull_request_review", original.headSha)) !==
              null;
          } catch (error) {
            fault = deliveryFault(error);
          } finally {
            client.release();
          }
        } else {
          const id = action === "duplicate push" ? "next push" : action;
          const input = headers(id, JSON.stringify({ action: id }), "pull_request");
          if (action === "old workflow" || action === "current workflow") {
            const ref = action === "old workflow" ? original : moved;
            fault = await deliver({
              kind: "review_approved",
              headers: { ...input, event: "workflow_run" },
              signal: { kind: "workflow_run", ...ref, prNumbers: [ref.prNumber] },
            });
          } else if (action === "maintainer") {
            fault = await deliver({
              kind: "review_approved",
              headers: { ...input, event: "pull_request_review" },
              signal: { kind: "pull_request_review", ref: moved },
            });
          } else {
            const ref =
              action === "open" || action === "push before open"
                ? original
                : action === "push" || action === "close"
                  ? moved
                  : later;
            fault = await deliver({
              kind: "pull_request",
              headers: input,
              ref,
              action: action === "open" ? "opened" : action === "close" ? "closed" : "synchronize",
              opts:
                action === "open"
                  ? {
                      authorTrust:
                        history.mode === "workflow admits"
                          ? "awaiting_approval"
                          : "awaiting_maintainer_approval",
                    }
                  : action === "close"
                    ? { lifecycle: { state: "closed", observedAt: "2025-01-01T00:00:00.000Z" } }
                    : undefined,
            });
          }
        }
        observe("step", {
          ...(await approvalSnapshot(db, key, admissions.slice(before), staleApproval)),
          fault,
        });
        if (action === "push before open") observe("reach", "no approval record");
        if (action === "push") observe("reach", "unadmitted push");
        if (action === "old workflow") observe("reach", "stale workflow");
        if (action === "old approval") observe("reach", "stale approval");
        if (action === "duplicate push") {
          observe("reach", "replayed push");
          observe("reach", history.mode);
        }
      }
    });
  },
  check: (_history, trace, expected) =>
    differs(
      "step",
      approvalLaw,
      trace.filter((entry) => entry.checkpoint === "step").map((entry) => entry.value),
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: "push admits a pending fork",
      history: { constructed: "maintainer gate" },
      law: approvalLaw,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "step" &&
          (entry.value as { row?: { state?: string } }).row?.state === "awaiting"
            ? {
                ...entry,
                value: { ...(entry.value as object), admitted: true, reviewCount: 1, jobs: 1 },
              }
            : entry,
        ),
    },
  ],
});

async function approvalSnapshot(
  db: Pool,
  key: string,
  jobs: string[],
  staleApproval: boolean | null,
) {
  const client = await db.connect();
  try {
    const row =
      (
        await client.query(
          "SELECT state, head_sha, approved_by, workflow_start_admits FROM pr_review_approvals WHERE resource_key=$1",
          [key],
        )
      ).rows[0] ?? null;
    const items = (
      await client.query(
        "SELECT id FROM agent_work_items WHERE resource_key=$1 AND type='review'",
        [key],
      )
    ).rows;
    return {
      row,
      admitted: await reviewPushAdmitted(client, key),
      awaitingNotice: await canPublishApprovalNotice(client, key, "awaiting"),
      withdrawnNotice: await canPublishApprovalNotice(client, key, "withdrawn"),
      reviewCount: items.length,
      jobs: jobs.filter((kind) => kind === "review").length,
      staleApproval,
    };
  } finally {
    client.release();
  }
}

const signatureCases = [
  "valid",
  "absent",
  "wrong prefix",
  "short",
  "long",
  "nonhex",
  "other digest",
  "changed body",
  "other key",
] as const;
const signatureArbitrary = fc.record({
  kind: fc.constantFrom(...signatureCases),
  key: fc.string({ minLength: 1, maxLength: 32, unit: "grapheme-ascii" }),
  body: fc.string({ maxLength: 100, unit: "grapheme" }),
});
type SignatureHistory = ReturnType<typeof signatureArbitrary.generate>["value"];
const signatureLaw = "signature authenticates exactly the original bytes";
oracleProperty({
  id: "intake-webhook-signature",
  owns: ["src/webhook/verifySignature.ts#verifyGithubWebhookSignature"],
  law: {
    statement:
      "For every payload and signature fixture, the exact lowercase sha256 digest for the raw body and key is accepted, every header whose digest-length body reaches the comparison uses constant-time comparison, and a header rejected before it can be a digest is refused without one.",
    authority:
      "GitHub Docs, Validating webhook deliveries: X-Hub-Signature-256 and constant-time comparison.",
    limits:
      "The oracle observes the call count of Node's timingSafeEqual; it does not measure timing or validate the crypto library.",
  },
  histories: {
    arbitrary: signatureArbitrary,
    runs: 30,
    fixedSeeds: [725443],
    bases: 1,
    states: signatureCases,
    constructed: signatureCases.map((kind) => ({
      name: kind,
      enters: [kind],
      build: (base: SignatureHistory) => ({ ...base, kind }),
    })),
  },
  model: ({ kind }) => ({
    verified: kind === "valid",
    timingSafeEqualCalls: ["valid", "other digest", "changed body", "other key", "nonhex"].includes(
      kind,
    )
      ? 1
      : 0,
  }),
  driver: async ({ kind, key, body }, observe) => {
    const bytes = new TextEncoder().encode(body);
    const encoder = new TextEncoder();
    const signingKey = await crypto.webcrypto.subtle.importKey(
      "raw",
      encoder.encode(key),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const hex = Buffer.from(await crypto.webcrypto.subtle.sign("HMAC", signingKey, bytes)).toString(
      "hex",
    );
    const value = `sha256=${hex}`;
    const alternate = hex[0] === "0" ? "1" : "0";
    const header =
      kind === "absent"
        ? undefined
        : kind === "wrong prefix"
          ? `SHA256=${hex}`
          : kind === "short"
            ? value.slice(0, -1)
            : kind === "long"
              ? `${value}0`
              : kind === "nonhex"
                ? `sha256=z${hex.slice(1)}`
                : kind === "other digest"
                  ? `sha256=${alternate}${hex.slice(1)}`
                  : value;
    const compared = vi.spyOn(crypto, "timingSafeEqual");
    try {
      let observation: Record<string, unknown>;
      try {
        const verified = verifyGithubWebhookSignature(
          kind === "other key" ? `${key}!` : key,
          Buffer.from(kind === "changed body" ? `${body}\n` : body),
          header,
        );
        observation = { verified, timingSafeEqualCalls: compared.mock.calls.length };
      } catch (error) {
        observation = { threw: error instanceof Error ? error.name : String(error) };
      }
      observe("verification", observation);
    } finally {
      compared.mockRestore();
    }
    observe("reach", kind);
  },
  check: (_plan, trace, expected) =>
    differs("verification", signatureLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "a changed raw body is accepted",
      history: { constructed: "changed body" },
      law: signatureLaw,
      corrupt: (trace) => [
        { checkpoint: "verification", value: { verified: true, timingSafeEqualCalls: 1 } },
        ...trace.slice(1),
      ],
    },
  ],
});

const positions = [
  "first",
  "quote",
  "fence",
  "tilde fence",
  "after prose",
  "inline code",
  "indented",
] as const;
const templateKinds = [
  "force",
  "preview",
  "bulk",
  "bulk all",
  "bulk empty exclude",
  "invalid bulk",
  "blank",
  "ask short",
  "ask single quoted",
  "ask boundary",
  "ask too long",
  "mention",
  "mention boundary",
  "mention too long",
  "other mention",
] as const;
const associations = [
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
  "CONTRIBUTOR",
  "NONE",
  "FIRST_TIMER",
  "FIRST_TIME_CONTRIBUTOR",
  "MANNEQUIN",
  null,
] as const;
const commandArbitrary = fc.record({
  position: fc.constantFrom(...positions),
  kind: fc.constantFrom(...templateKinds),
  association: fc.constantFrom(...associations),
  repository: fc.constantFrom("same", "fork", "missing", "missing base"),
  lowercase: fc.boolean(),
  wildcard: fc.boolean(),
  id: fc.integer({ min: 1, max: 90 }),
});
type CommandHistory = ReturnType<typeof commandArbitrary.generate>["value"];
const askLimit = 8192;
const botLogin = "fixture-agent[bot]";

const exampleTypes = [
  "quoted mention",
  "quoted mention with follow-up",
  "backtick fence",
  "tilde fence",
  "fenced mention with follow-up",
  "indented fence with follow-up",
  "fence opener mention",
  "mention after fence",
] as const;
const exampleHistory = fc.record({
  kind: fc.constantFrom(...exampleTypes),
  width: fc.integer({ min: 3, max: 8 }),
  indent: fc.integer({ min: 1, max: 6 }),
  subject: fc.stringMatching(/^[a-z]{4,20}$/),
});
type ExampleHistory = ReturnType<typeof exampleHistory.generate>["value"];
const exampleLaw = "bot mentions in quoted or fenced examples are inert";

function mentionExample({ kind, width, indent, subject }: ExampleHistory) {
  const question = `@fixture-agent[bot] What is ${subject}?`;
  const followUp = `Explain ${subject}.`;
  const marker = (fenced: boolean) => (fenced ? "~" : "`").repeat(width);
  const code = (fenced: boolean) => {
    const pad = " ".repeat(indent);
    return [
      `${marker(fenced)}ts`,
      question,
      `function ${subject}() {`,
      `${pad}return 1;`,
      `${pad}${pad}return 2;`,
      "}",
      marker(fenced),
    ].join("\n");
  };
  switch (kind) {
    case "quoted mention":
      return { body: `> ${question}`, mentioned: false, stripped: `> ${question}` };
    case "quoted mention with follow-up": {
      const body = `> ${question}\n\nCan you also show the caller?`;
      return { body, mentioned: false, stripped: body };
    }
    case "backtick fence":
    case "tilde fence": {
      const fenced = kind === "tilde fence";
      const body = `${marker(fenced)}text\n${question}\n${marker(fenced)}`;
      return { body, mentioned: false, stripped: body };
    }
    case "fenced mention with follow-up": {
      const block = code(false);
      const body = `${block}\n\n${followUp}`;
      return { body, mentioned: false, stripped: body };
    }
    case "indented fence with follow-up": {
      const block = code(false);
      return {
        body: `${block}\n\n${followUp} @fixture-agent`,
        mentioned: true,
        stripped: `${block}\n\n${followUp}`,
      };
    }
    case "fence opener mention": {
      // A mention on a fence delimiter belongs to the fence, not the question.
      const body = `${marker(false)}${question}\nfixture\n${marker(false)}`;
      return { body, mentioned: false, stripped: body };
    }
    case "mention after fence": {
      const block = `${marker(false)}text\nfunction ${subject}() {}\n${marker(false)}`;
      return {
        body: `${block}\n${followUp} @fixture-agent`,
        mentioned: true,
        stripped: `${block}\n${followUp}`,
      };
    }
    default:
      return kind satisfies never;
  }
}

function captureObservation(read: () => Record<string, unknown>) {
  try {
    return read();
  } catch (error) {
    return { threw: error instanceof Error ? error.name : String(error) };
  }
}

oracleProperty({
  id: "intake-example-mentions",
  owns: [
    "src/commands/parseBotMention.ts#commentMentionsBot",
    "src/commands/parseBotMention.ts#stripBotMentions",
    "src/commands/parseAskQuestion.ts#parseMentionAskQuestion",
  ],
  law: {
    statement:
      "For every modeled Markdown quote or fence, bot mentions in examples are inert, normal mention handling resumes after a closed fence, and literal lines reach the question unchanged, indentation included.",
    authority:
      "Decision by Pratham, 2026-12-08: mentions only trigger outside quotes and fences; docs/features.md Commands defines direct bot mentions.",
    limits:
      "Top-level Markdown quote lines and fenced blocks; no inline code, nested lists or full Markdown parsing. Non-literal prose still collapses runs of spaces and trims trailing space, and a mention at the start of a non-literal line leaves its leading space.",
  },
  histories: {
    arbitrary: exampleHistory,
    runs: 20,
    fixedSeeds: [725443],
    bases: 1,
    states: exampleTypes,
    constructed: exampleTypes.map((kind) => ({
      name: kind,
      enters: [kind],
      build: (base: ExampleHistory) => ({ ...base, kind }),
    })),
  },
  model: (history) => {
    const { mentioned, stripped } = mentionExample(history);
    return {
      mentioned,
      stripped,
      ask: mentioned ? { kind: "ok", question: stripped } : { kind: "not_ask" },
    };
  },
  driver: (history, observe) => {
    const { body } = mentionExample(history);
    observe(
      "mention",
      captureObservation(() => ({
        mentioned: commentMentionsBot(body, botLogin),
        stripped: stripBotMentions(body, botLogin),
        ask: parseAskQuestion(body, botLogin),
      })),
    );
    observe("reach", history.kind);
  },
  check: (_history, trace, expected) =>
    differs("mention", exampleLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "a displayed mention is treated as an ask",
      history: { constructed: "quoted mention" },
      law: exampleLaw,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "mention"
            ? { ...entry, value: { ...(entry.value as object), mentioned: true } }
            : entry,
        ),
    },
    {
      name: "a quoted mention with a follow-up is treated as an ask",
      history: { constructed: "quoted mention with follow-up" },
      law: exampleLaw,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "mention"
            ? { ...entry, value: { ...(entry.value as object), mentioned: true } }
            : entry,
        ),
    },
    {
      name: "the question loses literal-line indentation",
      history: { constructed: "indented fence with follow-up" },
      law: exampleLaw,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "mention"
            ? {
                ...entry,
                value: { ...(entry.value as object), stripped: "indented code flattened" },
              }
            : entry,
        ),
    },
  ],
});

function commandTemplate({ kind, id }: CommandHistory) {
  const brief = `diagnostic ${id}`;
  const atLimit = brief.padEnd(askLimit, "x");
  switch (kind) {
    case "force":
      return "/review force";
    case "preview":
      return "/triage preview";
    case "bulk":
      return `/triage all exclude ${id}, ${id + 1}`;
    case "bulk all":
      return "/triage all";
    case "bulk empty exclude":
      return "/triage all exclude";
    case "invalid bulk":
      return "/triage all exclude 9007199254740993";
    case "blank":
      return " \n\t\n ";
    case "ask short":
      return `/ask "${brief}"`;
    case "ask single quoted":
      return `/ask '${brief}'`;
    case "ask boundary":
      return `/ask ${atLimit}`;
    case "ask too long":
      return `/ask ${atLimit}x`;
    case "mention":
      return `@fixture-agent[bot] ${brief}`;
    case "mention boundary":
      return `@fixture-agent ${atLimit}`;
    case "mention too long":
      return `@fixture-agent ${atLimit}x`;
    case "other mention":
      return `@fixture-agent-extra ${brief}`;
    default:
      return kind satisfies never;
  }
}

function wrapCommand(command: string, position: CommandHistory["position"]) {
  switch (position) {
    case "first":
      return ` \r\n${command}`;
    case "quote":
      return `> ${command}`;
    case "fence":
      return "```txt\n" + command + "\n```";
    case "tilde fence":
      return "~~~\n" + command + "\n~~~";
    case "after prose":
      return `An example follows:\n${command}`;
    case "inline code":
      return "`" + command + "`";
    case "indented":
      return `    ${command}`;
    default:
      return position satisfies never;
  }
}

const commandLaw = "comments and authors are admitted by the documented grammar and trust policy";
oracleProperty({
  id: "intake-comment-commands",
  owns: [
    "src/commands/parseSlashCommand.ts#parseSlashCommand",
    "src/commands/parseSlashCommand.ts#parseTriageCommand",
    "src/commands/parseSlashCommand.ts#isReviewForceCommand",
    "src/commands/parseBotMention.ts#commentMentionsBot",
    "src/commands/parseBotMention.ts#stripBotMentions",
    "src/commands/parseAskQuestion.ts#parseAskQuestion",
    "src/commands/slashAssociation.ts#reviewAuthorTrust",
    "src/commands/slashAssociation.ts#isSlashAssociationAllowed",
  ],
  law: {
    statement:
      "For every modeled comment and author, slash commands are first-line only, real bot mentions are distinguished from similar logins, ask length is bounded, and fork trust never follows an untrusted association.",
    authority:
      "docs/features.md Commands and What runs on its own, test/parseSlashCommand.test.ts, and test/parseBotMention.test.ts.",
    limits:
      "Slash placement examples cover quotes and fences; mention fixtures cover plain conversation text; this is not a full Markdown parser. The lowercase axis proves association matching is case-insensitive, and constructed histories share states, so reach counts overlap rather than measure breadth.",
  },
  histories: {
    arbitrary: commandArbitrary,
    runs: 50,
    fixedSeeds: [725443],
    bases: 1,
    states: [
      ...positions,
      ...templateKinds,
      "untrusted",
      "trusted",
      "missing repository",
      "missing base",
      "explicit wildcard",
    ],
    constructed: [
      ...positions.map((position) => ({
        name: position,
        enters: [position],
        build: (base: CommandHistory) => ({ ...base, position, kind: "force" as const }),
      })),
      ...templateKinds.map((kind) => ({
        name: kind,
        enters: [kind],
        build: (base: CommandHistory) => ({ ...base, kind, position: "first" as const }),
      })),
      {
        name: "contributor in fork",
        enters: ["untrusted"],
        build: (base) => ({
          ...base,
          association: "CONTRIBUTOR",
          repository: "fork",
          wildcard: false,
        }),
      },
      {
        name: "trusted collaborator in fork",
        enters: ["trusted"],
        build: (base) => ({
          ...base,
          association: "COLLABORATOR",
          repository: "fork",
          lowercase: true,
          wildcard: false,
        }),
      },
      {
        name: "missing repo association stays untrusted",
        enters: ["missing repository"],
        build: (base) => ({
          ...base,
          association: "OWNER",
          repository: "missing",
          wildcard: false,
        }),
      },
      {
        name: "deployment chooses explicit wildcard",
        enters: ["explicit wildcard"],
        build: (base) => ({ ...base, association: null, repository: "fork", wildcard: true }),
      },
      {
        name: "trusted association without base metadata",
        enters: ["missing base"],
        build: (base) => ({ ...base, association: "OWNER", repository: "missing base" }),
      },
    ],
  },
  model: ({ kind, position, association, repository, wildcard, id }) => {
    const declared =
      association === "OWNER" || association === "MEMBER" || association === "COLLABORATOR";
    const maintainerOnly =
      association === "CONTRIBUTOR" ||
      association === "NONE" ||
      association === "FIRST_TIMER" ||
      association === "FIRST_TIME_CONTRIBUTOR";
    const trust =
      association === null || repository === "missing"
        ? "awaiting_approval"
        : declared || repository === "same"
          ? "trusted"
          : maintainerOnly
            ? "awaiting_maintainer_approval"
            : "awaiting_approval";
    const brief = `diagnostic ${id}`;
    const full = brief.padEnd(askLimit, "x");
    const mentioned =
      kind === "mention" || kind === "mention boundary" || kind === "mention too long";
    let commandResult: {
      slash: string | null;
      force: boolean;
      triage: unknown;
      ask: { kind: string; question?: string };
    } = {
      slash: null,
      force: false,
      triage: null,
      ask: { kind: "not_ask" },
    };
    if (mentioned) {
      commandResult = {
        slash: null,
        force: false,
        triage: null,
        ask:
          kind === "mention too long"
            ? { kind: "too_long" }
            : { kind: "ok", question: kind === "mention" ? brief : full },
      };
    } else if (position === "first") {
      if (kind === "force")
        commandResult = { slash: "review", force: true, triage: null, ask: { kind: "not_ask" } };
      if (
        kind === "preview" ||
        kind === "bulk" ||
        kind === "bulk all" ||
        kind === "bulk empty exclude" ||
        kind === "invalid bulk"
      ) {
        const triage =
          kind === "preview"
            ? { kind: "preview" }
            : kind === "bulk"
              ? { kind: "bulk", excludeThreadRootCommentIds: [id, id + 1] }
              : kind === "bulk all"
                ? { kind: "bulk", excludeThreadRootCommentIds: [] }
                : { kind: "invalid", reason: "invalid_exclude" };
        commandResult = { slash: "triage", force: false, triage, ask: { kind: "not_ask" } };
      } else if (
        kind === "ask short" ||
        kind === "ask single quoted" ||
        kind === "ask boundary" ||
        kind === "ask too long"
      ) {
        const ask =
          kind === "ask too long"
            ? { kind: "too_long" }
            : {
                kind: "ok",
                question: kind === "ask short" || kind === "ask single quoted" ? brief : full,
              };
        commandResult = { slash: "ask", force: false, triage: null, ask };
      }
    }
    const stripped = mentioned
      ? kind === "mention"
        ? brief
        : kind === "mention too long"
          ? `${full}x`
          : full
      : kind === "other mention"
        ? `@fixture-agent-extra ${brief}`
        : null;
    const askWithoutBot = mentioned ? { kind: "not_ask" } : commandResult.ask;
    return {
      trust,
      allowed: wildcard || declared,
      commandResult,
      mentioned,
      stripped,
      askWithoutBot,
      askWithBlankBot: askWithoutBot,
    };
  },
  driver: (history, observe) => {
    const { kind, position, association, repository, lowercase, wildcard } = history;
    const template = commandTemplate(history);
    const mentionKind = kind.startsWith("mention") || kind === "other mention";
    const body = mentionKind ? template : wrapCommand(template, position);
    const associationInput = lowercase ? (association?.toLowerCase() ?? null) : association;
    const trust = reviewAuthorTrust({
      author_association: associationInput,
      head: { repo: repository === "missing" ? null : { id: repository === "same" ? 7 : 8 } },
      base: repository === "missing base" ? undefined : { repo: { id: 7 } },
    });
    observe(
      "parse",
      captureObservation(() => ({
        trust,
        allowed: isSlashAssociationAllowed(
          new Set(wildcard ? ["*"] : ["MEMBER", "OWNER", "COLLABORATOR"]),
          associationInput,
        ),
        commandResult: {
          slash: parseSlashCommand(body),
          force: isReviewForceCommand(body),
          triage: parseTriageCommand(body),
          ask: parseAskQuestion(body, botLogin),
        },
        mentioned: commentMentionsBot(body, botLogin),
        stripped: mentionKind ? stripBotMentions(body, botLogin) : null,
        askWithoutBot: parseAskQuestion(body),
        askWithBlankBot: parseAskQuestion(body, ""),
      })),
    );
    if (!mentionKind) observe("reach", position);
    observe("reach", kind);
    if (association === "CONTRIBUTOR" && repository === "fork" && !wildcard)
      observe("reach", "untrusted");
    if (association === "COLLABORATOR" && repository === "fork" && lowercase && !wildcard)
      observe("reach", "trusted");
    if (repository === "missing") observe("reach", "missing repository");
    if (repository === "missing base") observe("reach", "missing base");
    if (wildcard) observe("reach", "explicit wildcard");
  },
  check: (_plan, trace, expected) =>
    differs("parse", commandLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "a quoted example starts a force review",
      history: { constructed: "quote" },
      law: commandLaw,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "parse"
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  commandResult: {
                    slash: "review",
                    force: true,
                    triage: null,
                    ask: { kind: "not_ask" },
                  },
                },
              }
            : entry,
        ),
    },
  ],
});
