import assert from "node:assert/strict";
import path from "node:path";
import type { Pool, PoolClient } from "pg";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConforms, createSpockTrace } from "tear-spock";
import { createReviewSummaryComment } from "../../src/review/publish/reviewPublish.ts";
import { renderProgressRevisionComment } from "../../src/review/run/reviewRender.ts";
import type { IssueCommentRef, PrSurface } from "../../src/github/prSurface.ts";
import type { FuzzTarget } from "../types.ts";

const SPEC_PATH = path.resolve(import.meta.dirname, "../../spec/progress_comment_revision.spock");
const WORK_ITEM = "wi-1";
const RESOURCE_KEY = "o/r#1";

type Revision = -1 | 0 | 1 | 3 | 4 | 5 | 6 | 7;
type Requested = 0 | 1 | 3 | 4 | 5 | 6 | 7;

const OBSERVE: readonly (readonly [Revision, Revision])[] = [
  [0, 0],
  [1, 1],
  [3, 5],
  [4, 4],
  [5, 5],
  [6, 5],
  [6, 6],
  [6, -1],
];
const REQUESTS: readonly Requested[] = [0, 1, 3, 4, 5, 6, 7];

type Snapshot = {
  sequencer: 0;
  comment_revision: number;
  stored_revision: number;
  has_comment: boolean;
  regressed: boolean;
  terminal: false;
};

function emptyState(): Snapshot {
  return {
    sequencer: 0,
    comment_revision: -1,
    stored_revision: -1,
    has_comment: false,
    regressed: false,
    terminal: false,
  };
}

function shouldSkip(comment: number, stored: number, requested: number): boolean {
  return (comment >= 0 && comment >= requested) || stored > requested;
}

function createPublisher() {
  let storedRevision = -1;
  let currentComment: IssueCommentRef | null = null;
  let wrote = false;

  const client = {
    async query(sql: string) {
      if (sql.includes("pg_try_advisory_lock")) {
        return { rows: [{ locked: true }], rowCount: 1 };
      }
      if (sql.includes("pg_advisory_unlock")) {
        return { rows: [{ unlocked: true }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO publish_records")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("progressGeneration")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("progressRevision")) {
        if (storedRevision < 0) return { rows: [], rowCount: 0 };
        return {
          rows: [{ work_item_id: WORK_ITEM, revision: storedRevision }],
          rowCount: 1,
        };
      }
      if (sql.includes("stubPostedAtMs")) {
        return { rows: [], rowCount: 0 };
      }
      throw new Error(`unexpected progress SQL: ${sql.slice(0, 160)}`);
    },
    release() {},
  } as unknown as PoolClient;

  const pool = {
    options: { max: 4 },
    query: client.query.bind(client),
    async connect() {
      return client;
    },
  } as unknown as Pool;

  const surface = {
    async findProgressComment() {
      return currentComment;
    },
    async upsertProgressComment() {
      wrote = true;
      return { id: currentComment?.id ?? 11, updated: true };
    },
  } as unknown as PrSurface;

  const summary = createReviewSummaryComment({
    prSurface: surface,
    reviewLens: "review",
    coordination: {
      pool,
      resourceKey: RESOURCE_KEY,
      workItemId: WORK_ITEM,
      leaseEpoch: null,
    },
  });

  return {
    async publish(comment: number, stored: number, requested: Requested) {
      storedRevision = stored;
      wrote = false;
      currentComment =
        comment < 0
          ? null
          : {
              id: 11,
              url: "https://example.test/11",
              body: `progress\n${renderProgressRevisionComment(comment, WORK_ITEM)}`,
            };
      const result =
        requested === 7
          ? await summary.conclude({ body: "progress" })
          : await summary.tick({ body: "progress", progressRevision: requested });
      return { wrote, skipped: result.skipped === true };
    },
  };
}

export const progressCommentRevisionTarget: FuzzTarget = {
  name: "progress-comment-revision",
  spec: "spec/progress_comment_revision.spock",
  description: "Progress comment publisher skip rule against progress_comment_revision.spock",
  async run(options: PropertyOptions) {
    const caseGen = gen.record({
      observed: gen.constantFrom(...OBSERVE),
      requested: gen.constantFrom(...REQUESTS),
    });
    await property(caseGen, async (randomCase) => {
      const publisher = createPublisher();
      const trace = createSpockTrace().init(emptyState());
      const cases: readonly (readonly [string, Revision, Revision, Requested])[] = [
        ["comment body revision 6 with stored 5 must skip request 1", 6, 5, 1],
        ["equal comment body revision must skip the same request", 6, 6, 6],
        ["older comment body revision must still be written", 1, 1, 4],
        ["conclude must write revision 7 over comment body revision 6", 6, 6, 7],
        [
          "publisher skip rule",
          randomCase.observed[0],
          randomCase.observed[1],
          randomCase.requested,
        ],
      ];

      for (const [label, comment, stored, requested] of cases) {
        const outcome = await publisher.publish(comment, stored, requested);
        const skip = shouldSkip(comment, stored, requested);
        const observed: Snapshot = {
          sequencer: 0,
          comment_revision: comment,
          stored_revision: stored,
          has_comment: comment >= 0,
          regressed: false,
          terminal: false,
        };
        trace.step(observed, "observe", [comment, stored]);
        const after: Snapshot = outcome.wrote
          ? {
              ...observed,
              comment_revision: requested,
              stored_revision: Math.max(stored, requested),
              has_comment: true,
              regressed: (comment >= 0 && comment > requested) || stored > requested,
            }
          : observed;
        trace.step(after, "publish", [requested]);
        assert.equal(outcome.wrote, !skip, label);
        assert.equal(outcome.skipped, skip, label);
      }

      await assertConforms(trace, { spec: SPEC_PATH, model: "safe" });
    }).run({
      ...options,
      name: "progress-comment-revision-conformance",
      testCommand: "npm run fuzz -- progress-comment-revision",
    });
  },
};
