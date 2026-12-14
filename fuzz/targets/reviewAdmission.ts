import assert from "node:assert/strict";
import path from "node:path";
import type { PoolClient } from "pg";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConforms, createSpockTrace } from "tear-spock";
import {
  approveAwaiting,
  canPublishApprovalNotice,
  insertAwaitingApproval,
  moveAwaitingHead,
  withdrawAwaiting,
} from "../../src/agentWork/intake/workItemRepository.ts";
import { prResourceKey } from "../../src/agentWork/types.ts";
import type { FuzzTarget } from "../types.ts";

const SPEC_PATH = path.resolve(import.meta.dirname, "../../spec/review_admission.spock");

type Head = "H1" | "H2";
type ApprovalState = "NoneRow" | "Awaiting" | "Approved" | "Withdrawn";
type PrState = "Open" | "Closed" | "Merged";

type Step =
  | { readonly op: "insert_awaiting"; readonly head: Head; readonly wfAdmits: boolean }
  | { readonly op: "move_awaiting_head"; readonly head: Head }
  | { readonly op: "approve_workflow"; readonly head: Head }
  | { readonly op: "approve_maintainer" }
  | { readonly op: "enqueue_direct" }
  | { readonly op: "slash_review" }
  | { readonly op: "publish_progress" }
  | { readonly op: "close_pr" }
  | { readonly op: "merge_pr" }
  | { readonly op: "reopen_pr" }
  | { readonly op: "publish_awaiting_notice" }
  | { readonly op: "publish_withdrawn_notice" };

const stepGen = gen.oneOf(
  gen.record({
    op: gen.constant("insert_awaiting" as const),
    head: gen.constantFrom("H1" as const, "H2" as const),
    wfAdmits: gen.bool(),
  }),
  gen.record({
    op: gen.constant("move_awaiting_head" as const),
    head: gen.constantFrom("H1" as const, "H2" as const),
  }),
  gen.record({
    op: gen.constant("approve_workflow" as const),
    head: gen.constantFrom("H1" as const, "H2" as const),
  }),
  gen.constant({ op: "approve_maintainer" as const }),
  gen.constant({ op: "enqueue_direct" as const }),
  gen.constant({ op: "slash_review" as const }),
  gen.constant({ op: "publish_progress" as const }),
  gen.constant({ op: "close_pr" as const }),
  gen.constant({ op: "merge_pr" as const }),
  gen.constant({ op: "reopen_pr" as const }),
  gen.constant({ op: "publish_awaiting_notice" as const }),
  gen.constant({ op: "publish_withdrawn_notice" as const }),
);

function createAdmissionDb() {
  let prState: PrState = "Open";
  let approvalRow: {
    headSha: Head;
    state: "awaiting" | "approved" | "withdrawn";
    workflowStartAdmits: boolean;
  } | null = null;
  let hasReviewWorkItem = false;
  let hasProgressComment = false;

  const client = {
    async query(sql: string, values?: readonly unknown[]) {
      if (sql.includes("INSERT INTO pr_review_approvals")) {
        if (approvalRow !== null || hasReviewWorkItem) return { rows: [], rowCount: 0 };
        approvalRow = {
          headSha: values?.[4] as Head,
          state: "awaiting",
          workflowStartAdmits: Boolean(values?.[6]),
        };
        return { rows: [{ resource_key: values?.[0] }], rowCount: 1 };
      }
      if (sql.includes("SET head_sha = $2")) {
        if (approvalRow !== null && approvalRow.state === "awaiting") {
          approvalRow.headSha = values?.[1] as Head;
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("SET state = 'approved'")) {
        const headSha = values?.[2] as Head | null;
        const requireWf = sql.includes("AND workflow_start_admits");
        if (
          approvalRow !== null &&
          approvalRow.state === "awaiting" &&
          (headSha === null || approvalRow.headSha === headSha) &&
          (!requireWf || approvalRow.workflowStartAdmits)
        ) {
          approvalRow.state = "approved";
          return {
            rows: [
              {
                resource_key: values?.[0],
                owner: "acme",
                repo: "app",
                pr_number: 1,
                head_sha: approvalRow.headSha,
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("SET state = 'withdrawn'")) {
        if (approvalRow !== null && approvalRow.state === "awaiting") {
          approvalRow.state = "withdrawn";
          return { rows: [{ resource_key: values?.[0] }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("FROM pr_review_approvals a")) {
        const wanted = values?.[1] as "awaiting" | "withdrawn";
        const lifecycleOk = wanted === "awaiting" || prState === "Closed" || prState === "Merged";
        const ok =
          approvalRow !== null &&
          approvalRow.state === wanted &&
          !hasProgressComment &&
          lifecycleOk;
        return { rows: ok ? [{ "?column?": 1 }] : [], rowCount: ok ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as PoolClient;

  const spockApproval = (): ApprovalState => {
    if (approvalRow === null) return "NoneRow";
    if (approvalRow.state === "awaiting") return "Awaiting";
    if (approvalRow.state === "approved") return "Approved";
    return "Withdrawn";
  };

  return {
    client,
    getState: () => ({
      prState,
      approval: spockApproval(),
      awaitingHead: approvalRow?.headSha ?? null,
      workflowStartAdmits: approvalRow?.workflowStartAdmits ?? false,
      hasReviewWorkItem,
      hasProgressComment,
    }),
    setPrState(next: PrState) {
      prState = next;
    },
    setHasReviewWorkItem() {
      hasReviewWorkItem = true;
    },
    setHasProgressComment() {
      hasProgressComment = true;
    },
  };
}

export const reviewAdmissionTarget: FuzzTarget = {
  name: "review-admission",
  spec: "spec/review_admission.spock",
  description: "Fuzzes approval-gated fork PR admission and notices against review_admission.spock",
  async run(options: PropertyOptions) {
    await property(gen.array(stepGen, { minLength: 1, maxLength: 16 }), async (steps: Step[]) => {
      const db = createAdmissionDb();
      const resourceKey = prResourceKey("acme", "app", 1);
      let awaitingNoticePublished = false;
      let withdrawnNoticePublished = false;

      const observe = () => {
        const st = db.getState();
        return {
          pr_state: st.prState,
          approval: st.approval,
          awaiting_head: st.awaitingHead,
          workflow_start_admits: st.workflowStartAdmits,
          has_review_work_item: st.hasReviewWorkItem,
          has_progress_comment: st.hasProgressComment,
          awaiting_notice_published: awaitingNoticePublished,
          withdrawn_notice_published: withdrawnNoticePublished,
          unauthorized_workflow_approve: false,
        };
      };

      const trace = createSpockTrace().init(observe());

      for (const step of steps) {
        const st = db.getState();
        switch (step.op) {
          case "insert_awaiting": {
            if (st.prState !== "Open") break;
            const inserted = await insertAwaitingApproval(
              db.client,
              {
                installationId: 1,
                owner: "acme",
                repo: "app",
                prNumber: 1,
                headSha: step.head,
              },
              "evt-1",
              step.wfAdmits,
            );
            if (inserted) trace.step(observe(), "insert_awaiting", [step.head, step.wfAdmits]);
            break;
          }
          case "move_awaiting_head": {
            if (st.approval !== "Awaiting" || st.prState !== "Open") break;
            await moveAwaitingHead(db.client, resourceKey, step.head);
            trace.step(observe(), "move_awaiting_head", [step.head]);
            break;
          }
          case "approve_workflow": {
            const approved = await approveAwaiting(
              db.client,
              resourceKey,
              "workflow_run",
              step.head,
            );
            if (approved) {
              assert.equal(st.workflowStartAdmits, true);
              db.setHasReviewWorkItem();
              trace.step(observe(), "approve_by_workflow_run", [step.head]);
            }
            break;
          }
          case "approve_maintainer": {
            const approved = await approveAwaiting(db.client, resourceKey, "pull_request_review");
            if (approved) {
              db.setHasReviewWorkItem();
              trace.step(observe(), "approve_by_maintainer", []);
            }
            break;
          }
          case "enqueue_direct": {
            if (st.prState === "Open" && st.approval === "NoneRow" && !st.hasReviewWorkItem) {
              db.setHasReviewWorkItem();
              trace.step(observe(), "enqueue_direct_review", []);
            }
            break;
          }
          case "slash_review": {
            if (st.prState === "Open" && !st.hasReviewWorkItem) {
              await approveAwaiting(db.client, resourceKey, "slash");
              db.setHasReviewWorkItem();
              trace.step(observe(), "slash_review", []);
            }
            break;
          }
          case "publish_progress": {
            if (st.hasReviewWorkItem && !st.hasProgressComment) {
              db.setHasProgressComment();
              trace.step(observe(), "publish_progress_comment", []);
            }
            break;
          }
          case "close_pr": {
            if (st.prState === "Open") {
              await withdrawAwaiting(db.client, resourceKey);
              db.setPrState("Closed");
              trace.step(observe(), "close_pr", []);
            }
            break;
          }
          case "merge_pr": {
            if (st.prState !== "Merged") {
              await withdrawAwaiting(db.client, resourceKey);
              db.setPrState("Merged");
              trace.step(observe(), "merge_pr", []);
            }
            break;
          }
          case "reopen_pr": {
            if (st.prState === "Closed") {
              db.setPrState("Open");
              trace.step(observe(), "reopen_pr", []);
            }
            break;
          }
          case "publish_awaiting_notice": {
            if (
              !awaitingNoticePublished &&
              (await canPublishApprovalNotice(db.client, resourceKey, "awaiting"))
            ) {
              awaitingNoticePublished = true;
              trace.step(observe(), "publish_awaiting_notice", []);
            }
            break;
          }
          case "publish_withdrawn_notice": {
            if (
              !withdrawnNoticePublished &&
              (await canPublishApprovalNotice(db.client, resourceKey, "withdrawn"))
            ) {
              withdrawnNoticePublished = true;
              trace.step(observe(), "publish_withdrawn_notice", []);
            }
            break;
          }
        }
      }

      await assertConforms(trace, { spec: SPEC_PATH, model: "safe" });
    }).run({
      ...options,
      name: "review-admission-conformance",
      testCommand: "npm run fuzz -- review-admission",
    });
  },
};
