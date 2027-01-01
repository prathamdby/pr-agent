import { createPublishContext } from "../../src/agentWork/publishOnce.ts";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Tool as PiTool } from "@earendil-works/pi-ai";
import { Pool } from "pg";
import { REPORT_OBSTACLE_NAME } from "../../src/agent/feedback/reportObstacle.ts";
import { createFeaturePiSession } from "../../src/agent/runtime/featureSession.ts";
import { createFakePiSession } from "../helpers/fakePiSession.ts";
import type { PiSessionCreateParams } from "../../src/agent/runtime/types.ts";
import { makeTestConfig } from "../helpers/config.ts";
import { claimSummaryCommentCreation } from "../../src/agentWork/publishRecordRepository.ts";
import { persistOperationIntent } from "../../src/agentWork/operationIntentRepository.ts";
import {
  PG_BOSS_INDEX_ADVISORY_LOCK_KEY,
  createStartedBoss,
  deterministicPgBossChildIndexName,
  ensureAgentQueues,
  ensureJobNameSingletonKeyIndex,
  stopBoss,
} from "../../src/agentWork/boss.ts";
import { runMigrations } from "../../src/db/migrations.ts";
import { ciCheckFactStorageKey, type CiCheckFact } from "../../src/review/ci.ts";
import { hasDatabase, integrationPool } from "./db.ts";
import { connectionStringForDatabase, quoteDatabaseIdent } from "./workerDatabases.ts";

const MIGRATIONS_DIR = join(import.meta.dirname, "../../migrations");

const EXPECTED_MIGRATIONS = [
  "001_agent_work.sql",
  "002_review_quality_lens.sql",
  "003_description_work.sql",
  "004_indexes.sql",
  "005_retention_indexes.sql",
  "006_retention_fk_indexes.sql",
  "007_ask_publish_records.sql",
  "008_review_tests_lens.sql",
  "009_summary_comment_claim.sql",
  "010_drop_max_attempts.sql",
  "011_triage_work.sql",
  "012_review_check_run_step.sql",
  "013_verification_work.sql",
  "014_slash_active_uniqueness.sql",
  "015_thread_reply_classification.sql",
  "016_agent_runtime_durability.sql",
  "017_agent_events.sql",
  "018_finding_history.sql",
  "019_code_index.sql",
  "020_github_installation_rate_limit_circuits.sql",
  "021_operation_intent_outcome_unknown.sql",
  "022_execution_epoch.sql",
  "023_pr_actor_leases.sql",
  "024_webhook_replay_protection.sql",
  "025_ask_quotas.sql",
  "026_lease_fenced_side_effects.sql",
  "027_verification_slash_active_uniqueness.sql",
  "028_triage_preview_step.sql",
  "029_ask_quota_execution_receipts.sql",
  "030_pr_head_ci_state.sql",
  "031_projection_repair_pending.sql",
  "032_agent_events_recorded_at_index.sql",
  "033_webhook_delivery_duplicates.sql",
  "034_pr_review_lifecycle.sql",
  "035_pr_review_approvals.sql",
  "036_drop_agent_runtime_durability.sql",
  "037_review_run_artifacts.sql",
  "038_github_capabilities.sql",
  "039_agent_traces.sql",
  "040_drop_agent_traces.sql",
  "041_drop_finding_history.sql",
  "042_pr_review_approvals_workflow_start_admits.sql",
  "043_index_usage.sql",
  "044_agent_feedback.sql",
  "045_source_qualified_ci_facts.sql",
  "046_relight_unknown_ci_rollup.sql",
  "047_ci_state_checks_trigger_scope.sql",
  "048_work_output_artifacts.sql",
  "049_verdict_projections.sql",
  "050_triage_artifact_kind.sql",
  "051_validate_triage_artifact_kind.sql",
  "052_retire_triage_work.sql",
  "053_universal_quotas_and_admission.sql",
  "054_finding_ledger_v2.sql",
  "055_tenant_keys_and_db_lease_fencing.sql",
  "056_missing_fk_and_query_indexes.sql",
  "057_tenant_keys_and_finding_ledger_expand.sql",
  "058_constraint_hardening_not_valid.sql",
  "059_validate_constraints_and_harden_triggers.sql",
  "060_drop_dead_tables_and_columns.sql",
].toSorted();

function migrationFilesOnDisk(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .toSorted();
}

describe.skipIf(!hasDatabase)("migrations (integration)", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = integrationPool();
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("records every migration file", async () => {
    const { rows } = await pool.query<{ version: string }>("SELECT version FROM schema_migrations");
    const versions = rows.map((r) => r.version).toSorted();
    expect(versions).toEqual(EXPECTED_MIGRATIONS);
    expect(versions).toEqual(migrationFilesOnDisk());
  });

  it("drops dead compatibility and duplicate quota tables without leaving invalid indexes or unvalidated constraints", async () => {
    expect(
      (
        await pool.query(
          `SELECT to_regclass('agent_phase_checkpoints') AS checkpoints,
                  to_regclass('agent_resume_snapshots') AS snapshots,
                  to_regclass('review_run_artifacts') AS review_artifacts,
                  to_regclass('code_index_snapshots') AS code_index_snapshots,
                  to_regclass('code_index_chunks') AS code_index_chunks,
                  to_regclass('universal_quota_buckets') AS universal_quota_buckets,
                  to_regclass('universal_quota_leases') AS universal_quota_leases`,
        )
      ).rows,
    ).toEqual([
      {
        checkpoints: null,
        snapshots: null,
        review_artifacts: null,
        code_index_snapshots: null,
        code_index_chunks: null,
        universal_quota_buckets: null,
        universal_quota_leases: null,
      },
    ]);

    const invalidIndexes = await pool.query<{ index_name: string }>(
      `SELECT i.indexrelid::regclass::text AS index_name
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND NOT i.indisvalid`,
    );
    expect(invalidIndexes.rows).toEqual([]);

    const unvalidatedConstraints = await pool.query<{ conname: string }>(
      `SELECT con.conname
         FROM pg_constraint con
         JOIN pg_namespace n ON n.oid = con.connamespace
        WHERE n.nspname = 'public'
          AND NOT con.convalidated`,
    );
    expect(unvalidatedConstraints.rows).toEqual([]);
  });

  it("drops the local agent trace tables and keeps work items", async () => {
    const { rows } = await pool.query<{
      spans: string | null;
      parts: string | null;
      blobs: string | null;
      work: string | null;
    }>(
      `SELECT to_regclass('agent_trace_spans') AS spans,
              to_regclass('agent_trace_parts') AS parts,
              to_regclass('agent_trace_blobs') AS blobs,
              to_regclass('agent_work_items') AS work`,
    );
    expect(rows).toEqual([{ spans: null, parts: null, blobs: null, work: "agent_work_items" }]);
  });

  it("drops the finding history table", async () => {
    const { rows } = await pool.query<{ history: string | null }>(
      "SELECT to_regclass('repo_finding_history') AS history",
    );
    expect(rows).toEqual([{ history: null }]);
  });

  it("creates retention-supporting indexes", async () => {
    const { rows } = await pool.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'agent_work_items'",
    );
    const names = rows.map((r) => r.indexname);
    expect(names).toContain("agent_work_items_superseded_by_idx");
    expect(names).toContain("agent_work_items_resource_type_status_idx");
    expect(names).toContain("agent_work_items_webhook_event_id_idx");
    expect(names).toContain("agent_work_items_status_retention_age_idx");
    expect(names).toContain("agent_work_items_slash_active_uniqueness_idx");
    expect(names).toContain("agent_work_items_ask_webhook_event_id_uniqueness_idx");
    expect(names).toContain("agent_work_items_owner_repo_head_sha_idx");
    expect(names).not.toContain("agent_work_items_status_idx");
    expect(names).not.toContain("agent_work_items_status_completed_at_idx");
    expect(names).not.toContain("agent_work_items_installation_status_idx");
    const indexDefs = rows.map((r) => r.indexdef).join("\n");
    expect(indexDefs).toContain("COALESCE(completed_at, updated_at)");
    expect(indexDefs).toContain("staleHeadRescheduled");
    expect(indexDefs).toMatch(/NULLS\s+NOT\s+DISTINCT/i);

    const publishIndexes = await pool.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'publish_records'",
    );
    const publishIndexNames = publishIndexes.rows.map((r) => r.indexname);
    expect(publishIndexNames).toContain("publish_records_work_item_id_idx");
    expect(publishIndexNames).toContain("publish_records_unique_shared_step_idx");
    expect(publishIndexNames).toContain("publish_records_unique_ask_work_item_step_idx");
    expect(publishIndexNames).toContain("publish_records_unique_check_run_work_item_step_idx");

    const duplicateIndexes = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'webhook_delivery_duplicates'",
    );
    const definitions = duplicateIndexes.rows.map((row) => row.indexdef).join("\n");
    expect(definitions).toContain("(received_at)");
    expect(definitions).not.toContain("(delivery_id, received_at)");
    expect(definitions).not.toContain("(body_sha256, received_at)");
    const droppedIndexes = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE indexname = ANY($1::text[])`,
      [
        [
          "github_installation_rate_limit_circuits_open_until_idx",
          "webhook_delivery_duplicates_delivery_id_received_at_idx",
          "webhook_delivery_duplicates_body_sha256_received_at_idx",
          "agent_events_install_recorded_idx",
          "github_head_ci_sources_retention_idx",
          "pr_head_ci_state_projection_repair_pending_idx",
        ],
      ],
    );
    expect(droppedIndexes.rows).toEqual([]);
    const leaseIndex = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'pr_actor_leases_work_item_epoch_idx'",
    );
    const leaseIndexDef = leaseIndex.rows.map((row) => row.indexdef).join("\n");
    expect(leaseIndexDef).toContain("(work_item_id, lease_epoch)");
    expect(leaseIndexDef).toMatch(/work_item_id IS NOT NULL/i);
    const lifecycle = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'pr_review_lifecycle'",
    );
    expect(lifecycle.rows.map((row) => row.indexdef).join("\n")).toContain("(webhook_event_id)");
    const constraints = await pool.query<{ definition: string }>(
      "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = 'pr_review_lifecycle'::regclass",
    );
    const contract = constraints.rows.map((row) => row.definition).join("\n");
    expect(contract).toContain("PRIMARY KEY (resource_key)");
    expect(contract).toContain("'open'");
    expect(contract).toContain("'closed'");
    expect(contract).toContain("'merged'");
    expect(contract).toContain("ON DELETE SET NULL");
    await runMigrations(pool);
    expect(
      (
        await pool.query("SELECT version FROM schema_migrations WHERE version = $1", [
          "034_pr_review_lifecycle.sql",
        ])
      ).rows,
    ).toHaveLength(1);
  });

  it("accepts outcome_unknown on operation_intents.status", async () => {
    const { rows } = await pool.query<{ check_clause: string }>(
      `SELECT pg_get_constraintdef(c.oid) AS check_clause
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'operation_intents'
          AND c.contype = 'c'
          AND c.conname = 'operation_intents_status_check'`,
    );
    expect(rows[0]?.check_clause ?? "").toContain("outcome_unknown");
  });

  it("stores lease epochs on durable intent and publish rows", async () => {
    const operationColumns = await pool.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_name = 'operation_intents'
          AND column_name = 'lease_epoch'`,
    );
    const publishColumns = await pool.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_name = 'publish_records'
          AND column_name = 'lease_epoch'`,
    );
    expect(operationColumns.rows).toHaveLength(1);
    expect(publishColumns.rows).toHaveLength(1);
  });

  it("fences matching, stale, and unleased durable writes", async () => {
    const workItemId = randomUUID();
    const resourceKey = `migration-lease-fence/${randomUUID()}#1`;
    const currentEpoch = 9;

    await pool.query(
      `INSERT INTO agent_work_items (
         id, type, source, status, owner, repo, pr_number, installation_id,
         head_sha, review_lens, resource_key, payload
       )
       VALUES ($1, 'review', 'auto', 'running', 'migration-lease-fence', 'r', 1, 1,
               'head', 'review', $2, '{}'::jsonb)`,
      [workItemId, resourceKey],
    );
    await pool.query(
      `INSERT INTO pr_actor_leases (
         resource_key, work_type, lease_epoch, work_item_id, holder_id, expires_at
       )
       VALUES ($1, 'review', $2, $3, 'migration-test-holder', now() + interval '5 minutes')`,
      [resourceKey, currentEpoch, workItemId],
    );

    try {
      const leasedIntent = await persistOperationIntent(pool, {
        workItemId,
        operationKey: "github:leased-intent",
        mutationKind: "github.test",
        leaseEpoch: currentEpoch,
      });
      expect(leasedIntent.leaseEpoch).toBe(currentEpoch);

      await expect(
        persistOperationIntent(pool, {
          workItemId,
          operationKey: "github:stale-intent",
          mutationKind: "github.test",
          leaseEpoch: currentEpoch - 1,
        }),
      ).rejects.toMatchObject({ code: "agent_work.pr_actor_lease_lost" });

      const unleasedIntent = await persistOperationIntent(pool, {
        workItemId,
        operationKey: "ask:unleased-intent",
        mutationKind: "github.ask_reply",
        detail: { step: "ask_reply" },
        leaseEpoch: null,
      });
      expect(unleasedIntent.leaseEpoch).toBeNull();

      const summaryResource = `${resourceKey}:summary`;
      await expect(
        claimSummaryCommentCreation(pool, workItemId, summaryResource, "review", currentEpoch),
      ).resolves.toBe(true);
      await expect(
        claimSummaryCommentCreation(
          pool,
          workItemId,
          `${resourceKey}:stale-summary`,
          "review",
          currentEpoch - 1,
        ),
      ).rejects.toMatchObject({ code: "agent_work.pr_actor_lease_lost" });
      await expect(
        claimSummaryCommentCreation(
          pool,
          workItemId,
          `${resourceKey}:unleased-summary`,
          "review",
          null,
        ),
      ).resolves.toBe(true);

      await createPublishContext(pool, {
        workItemId,
        resourceKey: `${resourceKey}:ask`,
        step: "ask_reply",
        githubId: 123,
        leaseEpoch: null,
        reviewLens: "ask",
      }).record();

      const { rows: intentRows } = await pool.query<{ lease_epoch: string | null }>(
        `SELECT lease_epoch FROM operation_intents
          WHERE work_item_id = $1 ORDER BY operation_key`,
        [workItemId],
      );
      expect(intentRows.map((row) => row.lease_epoch)).toEqual([null, String(currentEpoch)]);

      const { rows: publishRows } = await pool.query<{
        resource_key: string;
        lease_epoch: string | null;
      }>(
        `SELECT resource_key, lease_epoch FROM publish_records
          WHERE work_item_id = $1 ORDER BY resource_key`,
        [workItemId],
      );
      expect(publishRows).toEqual([
        { resource_key: `${resourceKey}:ask`, lease_epoch: null },
        { resource_key: `${resourceKey}:summary`, lease_epoch: String(currentEpoch) },
        { resource_key: `${resourceKey}:unleased-summary`, lease_epoch: null },
      ]);
    } finally {
      await pool.query("DELETE FROM pr_actor_leases WHERE resource_key = $1", [resourceKey]);
      await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
    }
  });

  it("retires queued and running triage work and releases triage leases under migration 052", async () => {
    const queuedTriage = randomUUID();
    const runningTriage = randomUUID();
    const reviewItem = randomUUID();
    const triageResource = `migration-triage/${randomUUID()}#1`;
    const reviewResource = `migration-triage/${randomUUID()}#2`;
    await pool.query(
      `INSERT INTO agent_work_items
         (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, payload)
       VALUES ($1, 'triage', 'auto', 'queued', 'migration-triage', 'r', 1, 1, 'head', NULL, $2, '{}'::jsonb),
              ($3, 'triage', 'auto', 'running', 'migration-triage', 'r', 1, 1, 'head', NULL, $2, '{}'::jsonb),
              ($4, 'review', 'auto', 'queued', 'migration-triage', 'r', 1, 1, 'head', 'review', $5, '{}'::jsonb)`,
      [queuedTriage, triageResource, runningTriage, reviewItem, reviewResource],
    );
    await pool.query(
      `INSERT INTO pr_actor_leases
         (resource_key, work_type, lease_epoch, work_item_id, holder_id, expires_at)
       VALUES ($1, 'triage', 4, $2, 'triage-holder', now() + interval '5 minutes'),
              ($3, 'review', 7, $4, 'review-holder', now() + interval '5 minutes')`,
      [triageResource, queuedTriage, reviewResource, reviewItem],
    );
    try {
      const sql = await readFile(join(MIGRATIONS_DIR, "052_retire_triage_work.sql"), "utf8");
      await pool.query(sql);

      const triageRows = await pool.query<{
        status: string;
        cancel_requested_at: Date | null;
        completed_at: Date | null;
        last_error: string | null;
      }>(
        `SELECT status, cancel_requested_at, completed_at, last_error
           FROM agent_work_items
          WHERE id = ANY($1::uuid[])
          ORDER BY id`,
        [[queuedTriage, runningTriage]],
      );
      expect(triageRows.rows).toHaveLength(2);
      for (const row of triageRows.rows) {
        expect(row.status).toBe("cancelled");
        expect(row.cancel_requested_at).not.toBeNull();
        expect(row.completed_at).not.toBeNull();
        expect(row.last_error).toBe("triage work type retired");
      }

      const control = await pool.query(
        `SELECT status, cancel_requested_at, completed_at, last_error
           FROM agent_work_items WHERE id = $1`,
        [reviewItem],
      );
      expect(control.rows).toEqual([
        { status: "queued", cancel_requested_at: null, completed_at: null, last_error: null },
      ]);

      const leases = await pool.query<{
        resource_key: string;
        work_item_id: string | null;
        holder_id: string | null;
        expired: boolean;
      }>(
        `SELECT resource_key, work_item_id, holder_id, expires_at <= now() AS expired
           FROM pr_actor_leases
          WHERE resource_key = ANY($1::text[])
          ORDER BY resource_key`,
        [[triageResource, reviewResource]],
      );
      expect(leases.rows).toEqual(
        [
          { resource_key: triageResource, work_item_id: null, holder_id: null, expired: true },
          {
            resource_key: reviewResource,
            work_item_id: reviewItem,
            holder_id: "review-holder",
            expired: false,
          },
        ].toSorted((left, right) => left.resource_key.localeCompare(right.resource_key)),
      );
    } finally {
      await pool.query("DELETE FROM pr_actor_leases WHERE resource_key = ANY($1::text[])", [
        [triageResource, reviewResource],
      ]);
      await pool.query("DELETE FROM agent_work_items WHERE id = ANY($1::uuid[])", [
        [queuedTriage, runningTriage, reviewItem],
      ]);
    }
  });

  it("stores head CI state and the extra publish-record steps", async () => {
    const table = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'pr_head_ci_state'`,
    );
    expect(table.rows).toHaveLength(1);

    const { rows: rollupCheck } = await pool.query<{ check_clause: string }>(
      `SELECT pg_get_constraintdef(c.oid) AS check_clause
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'pr_head_ci_state'
          AND c.contype = 'c'`,
    );
    const rollupClause = rollupCheck.map((row) => row.check_clause).join(" ");
    expect(rollupClause).toContain("pending");
    expect(rollupClause).toContain("unknown");

    const { rows: stepCheck } = await pool.query<{ check_clause: string }>(
      `SELECT pg_get_constraintdef(c.oid) AS check_clause
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'publish_records'
          AND c.contype = 'c'
          AND c.conname = 'publish_records_step_check'`,
    );
    const clause = stepCheck[0]?.check_clause ?? "";
    expect(clause).toContain("ci_cell");
    expect(clause).toContain("commit_status");
    expect(clause).toContain("verification_failure");

    const repairCol = await pool.query<{ column_name: string; column_default: string | null }>(
      `SELECT column_name, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'pr_head_ci_state'
          AND column_name = 'projection_repair_pending'`,
    );
    expect(repairCol.rows).toHaveLength(1);
    expect(repairCol.rows[0]?.column_default).toContain("false");
  });

  it("scopes the pr_head_ci_state checks validation trigger to INSERT or UPDATE OF checks", async () => {
    const { rows } = await pool.query<{ def: string }>(
      `SELECT pg_get_triggerdef(t.oid) AS def
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relname = 'pr_head_ci_state'
          AND t.tgname = 'pr_head_ci_state_checks_source_qualified'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.def).toMatch(/BEFORE INSERT OR UPDATE OF checks ON .*pr_head_ci_state/i);

    const headSha = `trigger-scope-${randomUUID()}`;
    const triggerScopeSql = await readFile(
      join(MIGRATIONS_DIR, "047_ci_state_checks_trigger_scope.sql"),
      "utf8",
    );
    await pool.query("DROP TRIGGER pr_head_ci_state_checks_source_qualified ON pr_head_ci_state");
    try {
      await pool.query(
        `INSERT INTO pr_head_ci_state (owner, repo, head_sha, checks, rollup, version)
         VALUES ('migration-shape-it', 'app', $1, $2::jsonb, 'passing', 1)`,
        [headSha, JSON.stringify({ lint: {} })],
      );
      await pool.query(triggerScopeSql);
      await expect(
        pool.query(
          `UPDATE pr_head_ci_state
           SET version = 2, authored = '{"status":"pending"}'::jsonb
           WHERE head_sha = $1`,
          [headSha],
        ),
      ).resolves.toMatchObject({ rowCount: 1 });
      await expect(
        pool.query("UPDATE pr_head_ci_state SET checks = checks WHERE head_sha = $1", [headSha]),
      ).rejects.toThrow(/source-qualified/);
    } finally {
      await pool.query("DELETE FROM pr_head_ci_state WHERE head_sha = $1", [headSha]);
      await pool.query(triggerScopeSql);
    }
  });

  it("upgrades legacy head CI rows and marks them for projection repair", async () => {
    const fact: CiCheckFact = {
      name: "lint",
      source: "check_run",
      status: "completed",
      conclusion: "success",
      url: "https://example.com/check",
      external_id: null,
      app_id: null,
      check_run_id: 1,
      observed_at: "2026-01-01T00:00:00.000Z",
    };
    const headSha = `legacy-${randomUUID()}`;
    await pool.query(
      "ALTER TABLE pr_head_ci_state DISABLE TRIGGER pr_head_ci_state_checks_source_qualified",
    );
    try {
      await pool.query(
        `INSERT INTO pr_head_ci_state (owner, repo, head_sha, checks, rollup, version, seeded_at)
         VALUES ('migration-shape-it', 'app', $1, $2::jsonb, 'passing', 1, now()),
                ('migration-shape-it', 'app', $3, '{}'::jsonb, 'none', 1, now())`,
        [headSha, JSON.stringify({ lint: fact }), `${headSha}-empty`],
      );
      const sql = await readFile(join(MIGRATIONS_DIR, "045_source_qualified_ci_facts.sql"), "utf8");
      await pool.query(sql);
    } finally {
      await pool.query(
        "ALTER TABLE pr_head_ci_state ENABLE TRIGGER pr_head_ci_state_checks_source_qualified",
      );
      const triggerScopeSql = await readFile(
        join(MIGRATIONS_DIR, "047_ci_state_checks_trigger_scope.sql"),
        "utf8",
      );
      await pool.query(triggerScopeSql);
    }

    const { rows } = await pool.query<{
      head_sha: string;
      checks: Record<string, CiCheckFact>;
      rollup: string;
      projection_repair_pending: boolean;
    }>(
      `SELECT head_sha, checks, rollup, projection_repair_pending
         FROM pr_head_ci_state
        WHERE owner = 'migration-shape-it' AND head_sha = ANY($1::text[])`,
      [[headSha, `${headSha}-empty`]],
    );
    const upgraded = rows.find((row) => row.head_sha === headSha);
    const empty = rows.find((row) => row.head_sha === `${headSha}-empty`);
    expect(upgraded?.checks).toEqual({ [ciCheckFactStorageKey(fact)]: fact });
    expect(upgraded?.rollup).toBe("unknown");
    expect(upgraded?.projection_repair_pending).toBe(true);
    expect(empty?.checks).toEqual({});
    expect(empty?.rollup).toBe("none");
    expect(empty?.projection_repair_pending).toBe(false);
  });

  it("re-arms unknown heads whose source record says the listing is current", async () => {
    const fact: CiCheckFact = {
      name: "lint",
      source: "check_run",
      status: "completed",
      conclusion: "success",
      url: null,
      external_id: null,
      app_id: null,
      check_run_id: 1,
      observed_at: "2026-01-01T00:00:00.000Z",
    };
    const headSha = `relight-${randomUUID()}`;
    const key = ciCheckFactStorageKey(fact);
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, seeded_at, projection_repair_pending)
       VALUES ('migration-shape-it', 'app', $1, $2::jsonb, 'unknown', 2, now(), false),
              ('migration-shape-it', 'app', $3, '{}'::jsonb, 'unknown', 2, now(), false)`,
      [headSha, JSON.stringify({ [key]: fact }), `${headSha}-empty`],
    );
    await pool.query(
      `INSERT INTO github_head_ci_sources
         (installation_id, owner, repo, head_sha, source, generation, access, listing_required)
       VALUES (1, 'migration-shape-it', 'app', $1, 'checks', 1, 'available', false),
              (1, 'migration-shape-it', 'app', $1, 'statuses', 1, 'denied', false)`,
      [headSha],
    );
    const sql = await readFile(join(MIGRATIONS_DIR, "046_relight_unknown_ci_rollup.sql"), "utf8");
    await pool.query(sql);

    const state = await pool.query<{ head_sha: string; projection_repair_pending: boolean }>(
      `SELECT head_sha, projection_repair_pending
         FROM pr_head_ci_state
        WHERE owner = 'migration-shape-it' AND head_sha = ANY($1::text[])`,
      [[headSha, `${headSha}-empty`]],
    );
    const sources = await pool.query<{ source: string; listing_required: boolean }>(
      `SELECT source, listing_required
         FROM github_head_ci_sources
        WHERE owner = 'migration-shape-it' AND head_sha = $1
        ORDER BY source`,
      [headSha],
    );
    expect(state.rows.find((row) => row.head_sha === headSha)?.projection_repair_pending).toBe(
      true,
    );
    expect(
      state.rows.find((row) => row.head_sha === `${headSha}-empty`)?.projection_repair_pending,
    ).toBe(false);
    expect(sources.rows).toEqual([
      { source: "checks", listing_required: true },
      { source: "statuses", listing_required: false },
    ]);
  });

  it("re-arms a fully denied unknown head without marking those sources listable", async () => {
    const fact: CiCheckFact = {
      name: "lint",
      source: "check_run",
      status: "completed",
      conclusion: "success",
      url: null,
      external_id: null,
      app_id: null,
      check_run_id: 1,
      observed_at: "2026-01-01T00:00:00.000Z",
    };
    const headSha = `relight-denied-${randomUUID()}`;
    const key = ciCheckFactStorageKey(fact);
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, seeded_at, projection_repair_pending)
       VALUES ('migration-shape-it', 'app', $1, $2::jsonb, 'unknown', 2, now(), false)`,
      [headSha, JSON.stringify({ [key]: fact })],
    );
    await pool.query(
      `INSERT INTO github_head_ci_sources
         (installation_id, owner, repo, head_sha, source, generation, access, listing_required)
       VALUES (1, 'migration-shape-it', 'app', $1, 'checks', 1, 'denied', false),
              (1, 'migration-shape-it', 'app', $1, 'statuses', 1, 'denied', false)`,
      [headSha],
    );
    const sql = await readFile(join(MIGRATIONS_DIR, "046_relight_unknown_ci_rollup.sql"), "utf8");
    await pool.query(sql);

    const state = await pool.query<{ projection_repair_pending: boolean }>(
      `SELECT projection_repair_pending
         FROM pr_head_ci_state
        WHERE owner = 'migration-shape-it' AND head_sha = $1`,
      [headSha],
    );
    const sources = await pool.query<{ source: string; listing_required: boolean }>(
      `SELECT source, listing_required
         FROM github_head_ci_sources
        WHERE owner = 'migration-shape-it' AND head_sha = $1
        ORDER BY source`,
      [headSha],
    );
    expect(state.rows[0]?.projection_repair_pending).toBe(true);
    expect(sources.rows).toEqual([
      { source: "checks", listing_required: false },
      { source: "statuses", listing_required: false },
    ]);
  });

  it("re-arms an unknown head that has no source rows and creates none", async () => {
    const fact: CiCheckFact = {
      name: "lint",
      source: "check_run",
      status: "completed",
      conclusion: "success",
      url: null,
      external_id: null,
      app_id: null,
      check_run_id: 1,
      observed_at: "2026-01-01T00:00:00.000Z",
    };
    const headSha = `relight-sourceless-${randomUUID()}`;
    const key = ciCheckFactStorageKey(fact);
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, seeded_at, projection_repair_pending)
       VALUES ('migration-shape-it', 'app', $1, $2::jsonb, 'unknown', 2, now(), false)`,
      [headSha, JSON.stringify({ [key]: fact })],
    );
    const sql = await readFile(join(MIGRATIONS_DIR, "046_relight_unknown_ci_rollup.sql"), "utf8");
    await pool.query(sql);

    const state = await pool.query<{ projection_repair_pending: boolean }>(
      `SELECT projection_repair_pending
         FROM pr_head_ci_state
        WHERE owner = 'migration-shape-it' AND head_sha = $1`,
      [headSha],
    );
    const sources = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM github_head_ci_sources
        WHERE owner = 'migration-shape-it' AND head_sha = $1`,
      [headSha],
    );
    expect(state.rows[0]?.projection_repair_pending).toBe(true);
    expect(sources.rows[0]?.count).toBe("0");
  });

  it("rejects head CI fact maps whose keys are not source-qualified", async () => {
    const fact = {
      name: "lint",
      source: "check_run",
      status: "completed",
      conclusion: "success",
      url: null,
      external_id: null,
      app_id: null,
      check_run_id: 1,
      observed_at: "2026-01-01T00:00:00.000Z",
    };
    await expect(
      pool.query(
        `INSERT INTO pr_head_ci_state (owner, repo, head_sha, checks, rollup, version)
         VALUES ('migration-shape-it', 'app', 'head', $1::jsonb, 'passing', 1)`,
        [JSON.stringify({ lint: fact })],
      ),
    ).rejects.toThrow(/source-qualified/);
    await expect(
      pool.query(
        `INSERT INTO pr_head_ci_state (owner, repo, head_sha, checks, rollup, version)
         VALUES ('migration-shape-it', 'app', 'malformed-head', $1::jsonb, 'passing', 1)`,
        [JSON.stringify({ lint: {} })],
      ),
    ).rejects.toThrow(/source-qualified/);
  });

  it("stores one obstacle report per reviewer and continues when the database is down", async () => {
    const id = randomUUID();
    const owner = "feedback-it";
    await pool.query(
      `INSERT INTO agent_work_items (
         id, type, source, status, owner, repo, pr_number, installation_id,
         head_sha, review_lens, resource_key, payload
       ) VALUES ($1, 'review', 'auto', 'running', $2, 'app', 12, 7, 'abc', 'review', $3, '{}'::jsonb)`,
      [id, owner, `feedback-it-${id}`],
    );
    const dead = new Pool({
      connectionString: "postgres://127.0.0.1:1/none",
      connectionTimeoutMillis: 5_000,
      max: 1,
    });
    try {
      const cfg = makeTestConfig({ agentEvents: { enabled: true } });
      const sessionContext = {
        pool,
        workItemId: id,
        installationId: 7,
        owner,
        repo: "app",
        prNumber: 12,
        executionId: "execution-1",
        attemptCount: 1,
      };
      const opened = new Map<string, PiSessionCreateParams>();
      const createSession = async (params: PiSessionCreateParams) => {
        opened.set(params.specialistId ?? params.role, params);
        return createFakePiSession(params, () => "").session;
      };
      const dummy: PiTool = {
        name: "execute",
        description: "read",
        parameters: { type: "object", properties: {} },
      };
      const openSpecialist = (specialistId: "security" | "quality" | "tests") =>
        createFeaturePiSession({
          createSession,
          role: "specialist",
          specialistId,
          cfg,
          systemPrompt: "system",
          tools: [dummy],
          executors: { execute: async () => ({ ok: true }) },
          sessionContext:
            specialistId === "tests" ? { ...sessionContext, pool: dead } : sessionContext,
        });
      await openSpecialist("security");
      await openSpecialist("quality");
      await createFeaturePiSession({
        createSession,
        role: "ci_summary",
        cfg,
        systemPrompt: "system",
        tools: [],
        executors: {},
        sessionContext,
      });
      await openSpecialist("tests");

      const security = opened.get("security");
      const quality = opened.get("quality");
      const tests = opened.get("tests");
      const quiet = opened.get("ci_summary");
      const securityExecutor = security?.executors[REPORT_OBSTACLE_NAME];
      const qualityExecutor = quality?.executors[REPORT_OBSTACLE_NAME];
      const testsExecutor = tests?.executors[REPORT_OBSTACLE_NAME];
      if (!securityExecutor || !qualityExecutor || !testsExecutor) {
        throw new Error("report_obstacle missing from a specialist session");
      }
      expect(quiet?.tools.map((tool) => tool.name)).not.toContain(REPORT_OBSTACLE_NAME);
      await createFeaturePiSession({
        createSession,
        role: "specialist",
        specialistId: "correctness",
        cfg,
        systemPrompt: "system",
        tools: [dummy],
        executors: { execute: async () => ({ ok: true }) },
      });
      const missingContext = opened.get("correctness")?.executors[REPORT_OBSTACLE_NAME];
      if (!missingContext) throw new Error("report_obstacle missing without run context");

      const call = {
        signal: AbortSignal.timeout(2_000),
      };
      const securityResult = await securityExecutor(
        {
          intent: "Find callers of save().",
          obstacle: "tool",
          subject: "searchWorkspace",
          problem: "Security search returned no hits.",
          expected: "Matches for save( in src/.",
          severity: "blocked",
        },
        { ...call, toolCallId: "call-security" },
      );
      const duplicate = await securityExecutor(
        {
          intent: "Find callers of save().",
          obstacle: "tool",
          subject: "searchWorkspace",
          problem: "This duplicate must not be stored.",
          expected: "Matches for save( in src/.",
          severity: "blocked",
        },
        { ...call, toolCallId: "call-security" },
      );
      const qualityResult = await qualityExecutor(
        {
          intent: "Read the quality rules.",
          obstacle: "prompt",
          subject: "quality prompt",
          problem: "Quality prompt told me to ignore the diff. ghp_abcdefghijklmnopqrst",
          expected: "A rule that points at the changed lines.",
          severity: "degraded",
        },
        { ...call, toolCallId: "call-quality" },
      );

      expect(securityResult).toEqual({ recorded: true });
      expect(duplicate).toEqual({ recorded: true });
      expect(qualityResult).toEqual({ recorded: true });
      expect(JSON.stringify(securityResult)).not.toContain("Quality prompt");
      expect(JSON.stringify(qualityResult)).not.toContain("Security search");

      const { rows } = await pool.query<{
        specialist: string;
        group_key: string;
        model: string;
        provider: string;
        owner: string;
        repo: string;
        pr_number: number;
        session_role: string;
        obstacle: string;
        subject: string;
        intent: string;
        problem: string;
        expected: string;
        severity: string;
        execution_id: string;
        attempt_count: number;
        recorded_at: Date;
      }>(
        `SELECT specialist, group_key, model, provider, owner, repo, pr_number, session_role,
                obstacle, subject, intent, problem, expected, severity, execution_id,
                attempt_count, recorded_at
           FROM agent_feedback
          WHERE work_item_id = $1
          ORDER BY specialist`,
        [id],
      );
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.specialist === "security")).toMatchObject({
        group_key: "tool:searchworkspace",
        owner,
        repo: "app",
        pr_number: 12,
        session_role: "specialist",
        obstacle: "tool",
        subject: "searchWorkspace",
        intent: "Find callers of save().",
        problem: "Security search returned no hits.",
        expected: "Matches for save( in src/.",
        severity: "blocked",
        execution_id: "execution-1",
        attempt_count: 1,
        model: security?.primary.model,
        provider: security?.primary.provider,
      });
      expect(rows.find((row) => row.specialist === "security")?.recorded_at).toBeInstanceOf(Date);
      expect(rows.find((row) => row.specialist === "quality")).toMatchObject({
        group_key: "prompt:quality prompt",
        problem: "Quality prompt told me to ignore the diff. [redacted]",
        severity: "degraded",
        model: quality?.primary.model,
      });

      const invalid = await securityExecutor({}, { ...call, toolCallId: "call-invalid" });
      expect(invalid).toMatchObject({ recorded: false });
      expect(invalid).toHaveProperty("error");
      const afterInvalid = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM agent_feedback WHERE work_item_id = $1",
        [id],
      );
      expect(afterInvalid.rows[0]?.n).toBe(2);

      const started = Date.now();
      const down = await testsExecutor(
        {
          intent: "Read the test file.",
          obstacle: "tool",
          subject: "readWorkspaceFile",
          problem: "The database was down.",
          expected: "A stored report.",
          severity: "noise",
        },
        { ...call, toolCallId: "call-tests" },
      );
      expect(down).toEqual({ recorded: false });
      expect(Date.now() - started).toBeLessThan(2_000);
      const afterDown = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM agent_feedback WHERE work_item_id = $1",
        [id],
      );
      expect(afterDown.rows[0]?.n).toBe(2);
      const unstored = await missingContext(
        {
          intent: "Read the changed test.",
          obstacle: "instruction",
          subject: "review contract",
          problem: "The run had no repository context.",
          expected: "A stored report.",
          severity: "noise",
        },
        { ...call, toolCallId: "call-correctness" },
      );
      expect(unstored).toEqual({ recorded: false });
      const afterMissing = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM agent_feedback WHERE work_item_id = $1",
        [id],
      );
      expect(afterMissing.rows[0]?.n).toBe(2);
      await createFeaturePiSession({
        createSession,
        role: "specialist",
        specialistId: "disabled",
        cfg: makeTestConfig({ agentEvents: { enabled: false } }),
        systemPrompt: "system",
        tools: [dummy],
        executors: { execute: async () => ({ ok: true }) },
        sessionContext,
      });
      const disabledExecutor = opened.get("disabled")?.executors[REPORT_OBSTACLE_NAME];
      if (!disabledExecutor) throw new Error("report_obstacle missing when disabled");
      const disabled = await disabledExecutor(
        {
          intent: "Read the changed test.",
          obstacle: "instruction",
          subject: "review contract",
          problem: "Agent events are disabled.",
          expected: "A stored report.",
          severity: "noise",
        },
        { ...call, toolCallId: "call-disabled" },
      );
      expect(disabled).toEqual({ recorded: false });
      const afterDisabled = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM agent_feedback WHERE work_item_id = $1",
        [id],
      );
      expect(afterDisabled.rows[0]?.n).toBe(2);
    } finally {
      await dead.end();
      await pool.query("DELETE FROM agent_feedback WHERE work_item_id = $1", [id]);
      await pool.query("DELETE FROM agent_work_items WHERE id = $1", [id]);
    }
  });
});

async function withDisposableDatabase<T>(
  suffix: string,
  fn: (connectionString: string, dbName: string) => Promise<T>,
): Promise<T> {
  const baseUrl = process.env.DATABASE_URL;
  if (!baseUrl) throw new Error("DATABASE_URL is required");
  const token = randomUUID().replaceAll("-", "").slice(0, 10);
  const dbName = `pr_agent_mig_${suffix}_${token}`.slice(0, 60);
  const adminPool = disposablePool(baseUrl);
  const quoted = quoteDatabaseIdent(dbName);
  try {
    await adminPool.query(`CREATE DATABASE ${quoted}`);
    const dbUrl = connectionStringForDatabase(baseUrl, dbName);
    return await fn(dbUrl, dbName);
  } finally {
    await adminPool.query(`DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`).catch(() => undefined);
    await adminPool.end();
  }
}

function disposablePool(connectionString: string): Pool {
  const pool = new Pool({ connectionString, max: 1 });
  pool.on("error", () => undefined);
  return pool;
}

function productionTimeoutPool(connectionString: string, max = 4): Pool {
  const pool = new Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 60_000,
    lock_timeout: 10_000,
    idle_in_transaction_session_timeout: 60_000,
  });
  pool.on("error", () => undefined);
  return pool;
}

function createFixtureDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "pr-agent-mig-fixture-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

describe.skipIf(!hasDatabase)("concurrent index migrations (integration)", () => {
  it("applies fresh historical migrations, skips recorded versions, and upgrades partial historical state transactionally", async () => {
    await withDisposableDatabase("hist", async (dbUrl) => {
      const dbPool = productionTimeoutPool(dbUrl);
      try {
        await runMigrations(dbPool);
        const appliedFirst = await dbPool.query<{ version: string }>(
          "SELECT version FROM schema_migrations ORDER BY version",
        );
        expect(appliedFirst.rows.map((r) => r.version)).toEqual(EXPECTED_MIGRATIONS);

        const beforeTimestamps = await dbPool.query<{ version: string; applied_at: Date }>(
          "SELECT version, applied_at FROM schema_migrations ORDER BY version",
        );
        await runMigrations(dbPool);
        const afterTimestamps = await dbPool.query<{ version: string; applied_at: Date }>(
          "SELECT version, applied_at FROM schema_migrations ORDER BY version",
        );
        expect(afterTimestamps.rows).toEqual(beforeTimestamps.rows);
      } finally {
        await dbPool.end();
      }
    });

    await withDisposableDatabase("partial", async (dbUrl) => {
      const dbPool = productionTimeoutPool(dbUrl);
      const partialDir = mkdtempSync(join(tmpdir(), "pr-agent-mig-partial-"));
      try {
        const omittedForPartialUpgrade: Record<string, true> = {
          "051_validate_triage_artifact_kind.sql": true,
          "052_retire_triage_work.sql": true,
          "053_universal_quotas_and_admission.sql": true,
          "054_finding_ledger_v2.sql": true,
          "055_tenant_keys_and_db_lease_fencing.sql": true,
        };
        for (const name of EXPECTED_MIGRATIONS) {
          if (omittedForPartialUpgrade[name]) continue;
          writeFileSync(join(partialDir, name), await readFile(join(MIGRATIONS_DIR, name), "utf8"));
        }
        await runMigrations(dbPool, { migrationsDir: partialDir });
        expect(
          (
            await dbPool.query<{ convalidated: boolean }>(
              "SELECT convalidated FROM pg_constraint WHERE conname = 'work_output_artifacts_artifact_kind_v2_check'",
            )
          ).rows[0]?.convalidated,
        ).toBe(false);

        await runMigrations(dbPool);
        expect(
          (
            await dbPool.query<{ convalidated: boolean }>(
              "SELECT convalidated FROM pg_constraint WHERE conname = 'work_output_artifacts_artifact_kind_v2_check'",
            )
          ).rows[0]?.convalidated,
        ).toBe(true);
        const count = await dbPool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM schema_migrations",
        );
        expect(count.rows[0]?.n).toBe(EXPECTED_MIGRATIONS.length);
      } finally {
        rmSync(partialDir, { recursive: true, force: true });
        await dbPool.end();
      }
    });
  });

  it("rolls back both schema changes and version record when a transactional migration fails", async () => {
    await withDisposableDatabase("txfail", async (dbUrl) => {
      const dbPool = productionTimeoutPool(dbUrl);
      const dir = createFixtureDir({
        "049_tx_rollback.sql":
          "CREATE TABLE tx_rollback_probe (id bigint PRIMARY KEY);\nSELECT 1 / 0;\n",
      });
      try {
        await expect(runMigrations(dbPool, { migrationsDir: dir })).rejects.toMatchObject({
          code: "22012",
        });
        expect(
          (await dbPool.query("SELECT to_regclass('tx_rollback_probe') AS rel")).rows[0]?.rel,
        ).toBeNull();
        expect(
          (
            await dbPool.query("SELECT version FROM schema_migrations WHERE version = $1", [
              "049_tx_rollback.sql",
            ])
          ).rows,
        ).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
        await dbPool.end();
      }
    });
  });

  it("validates before execution, resumes partial files, reconciles interrupted version inserts, and works on max:1 pools", async () => {
    await withDisposableDatabase("notx", async (dbUrl) => {
      const dbPool = productionTimeoutPool(dbUrl, 1);
      const setupDir = createFixtureDir({
        "049_create_items.sql":
          "CREATE TABLE fixture_items (id bigint PRIMARY KEY, code text, created_at timestamptz);\n",
      });
      const invalidSecondDir = createFixtureDir({
        "050_invalid_second.sql": [
          "-- migration: no-transaction",
          "CREATE INDEX CONCURRENTLY IF NOT EXISTS fixture_items_created_idx ON fixture_items (created_at);",
          "ALTER TABLE fixture_items ADD COLUMN forbidden text;",
        ].join("\n"),
      });
      const multiDir = createFixtureDir({
        "050_multi_concurrent.sql": [
          "-- migration: no-transaction",
          "CREATE INDEX CONCURRENTLY IF NOT EXISTS fixture_items_created_idx ON fixture_items (created_at DESC NULLS LAST);",
          "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS fixture_items_code_uidx ON fixture_items (code) WHERE code IS NOT NULL;",
        ].join("\n"),
      });
      try {
        await runMigrations(dbPool, { migrationsDir: setupDir });
        await dbPool.query(
          "INSERT INTO fixture_items (id, code, created_at) VALUES (1, 'dup', now()), (2, 'dup', now())",
        );

        await expect(
          runMigrations(dbPool, { migrationsDir: invalidSecondDir }),
        ).rejects.toMatchObject({ code: "db.migration_statement_disallowed" });
        expect(
          (await dbPool.query("SELECT to_regclass('fixture_items_created_idx') AS rel")).rows[0]
            ?.rel,
        ).toBeNull();

        await expect(runMigrations(dbPool, { migrationsDir: multiDir })).rejects.toMatchObject({
          code: "23505",
        });
        const survived = await dbPool.query<{ oid: string; indisvalid: boolean }>(
          `SELECT c.oid::text AS oid, i.indisvalid
             FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
            WHERE c.relname = 'fixture_items_created_idx'`,
        );
        expect(survived.rows).toEqual([{ oid: expect.any(String), indisvalid: true }]);
        const survivedOid = survived.rows[0]?.oid;
        expect(
          (await dbPool.query("SELECT to_regclass('fixture_items_code_uidx') AS rel")).rows[0]?.rel,
        ).toBeNull();
        expect(
          (
            await dbPool.query("SELECT version FROM schema_migrations WHERE version = $1", [
              "050_multi_concurrent.sql",
            ])
          ).rows,
        ).toEqual([]);

        await dbPool.query("DELETE FROM fixture_items WHERE id = 2");
        await runMigrations(dbPool, { migrationsDir: multiDir });

        const afterResume = await dbPool.query<{
          relname: string;
          oid: string;
          indisvalid: boolean;
          indisready: boolean;
          indislive: boolean;
        }>(
          `SELECT c.relname, c.oid::text AS oid, i.indisvalid, i.indisready, i.indislive
             FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
            WHERE c.relname IN ('fixture_items_created_idx', 'fixture_items_code_uidx')
            ORDER BY c.relname`,
        );
        expect(afterResume.rows).toEqual([
          {
            relname: "fixture_items_code_uidx",
            oid: expect.any(String),
            indisvalid: true,
            indisready: true,
            indislive: true,
          },
          {
            relname: "fixture_items_created_idx",
            oid: survivedOid,
            indisvalid: true,
            indisready: true,
            indislive: true,
          },
        ]);
        const uniqueOid = afterResume.rows[0]?.oid;

        await dbPool.query("DELETE FROM schema_migrations WHERE version = $1", [
          "050_multi_concurrent.sql",
        ]);
        await runMigrations(dbPool, { migrationsDir: multiDir });

        const afterReconcile = await dbPool.query<{ relname: string; oid: string }>(
          `SELECT c.relname, c.oid::text AS oid
             FROM pg_class c
            WHERE c.relname IN ('fixture_items_created_idx', 'fixture_items_code_uidx')
            ORDER BY c.relname`,
        );
        expect(afterReconcile.rows).toEqual([
          { relname: "fixture_items_code_uidx", oid: uniqueOid },
          { relname: "fixture_items_created_idx", oid: survivedOid },
        ]);
        expect(
          (
            await dbPool.query("SELECT version FROM schema_migrations WHERE version = $1", [
              "050_multi_concurrent.sql",
            ])
          ).rows,
        ).toHaveLength(1);

        const client = await dbPool.connect();
        try {
          const settings = await client.query<{
            statement_timeout: string;
            lock_timeout: string;
          }>(
            "SELECT current_setting('statement_timeout') AS statement_timeout, current_setting('lock_timeout') AS lock_timeout",
          );
          expect(settings.rows[0]).toEqual({
            statement_timeout: "1min",
            lock_timeout: "10s",
          });
          const advisoryLocks = await client.query<{ count: number }>(
            "SELECT count(*)::int AS count FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory'",
          );
          expect(advisoryLocks.rows[0]?.count).toBe(0);
        } finally {
          client.release();
        }
      } finally {
        rmSync(setupDir, { recursive: true, force: true });
        rmSync(invalidSecondDir, { recursive: true, force: true });
        rmSync(multiDir, { recursive: true, force: true });
        await dbPool.end();
      }
    });
  });

  it("recovers genuine invalid residue, rejects mismatches/protected drops, and supports idempotent concurrent drops", async () => {
    await withDisposableDatabase("recover", async (dbUrl) => {
      const dbPool = productionTimeoutPool(dbUrl);
      const recoverDir = createFixtureDir({
        "049_unique_code.sql": [
          "-- migration: no-transaction",
          "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS items_code_uidx ON items (code);",
        ].join("\n"),
      });
      const mismatchIndexDir = createFixtureDir({
        "050_mismatch_idx.sql": [
          "-- migration: no-transaction",
          "CREATE INDEX CONCURRENTLY IF NOT EXISTS items_wrong_idx ON items (code);",
        ].join("\n"),
      });
      const mismatchTableDir = createFixtureDir({
        "051_mismatch_rel.sql": [
          "-- migration: no-transaction",
          "CREATE INDEX CONCURRENTLY IF NOT EXISTS colliding_table ON items (code);",
        ].join("\n"),
      });
      const dropDir = createFixtureDir({
        "052_drop_idx.sql": [
          "-- migration: no-transaction",
          "DROP INDEX CONCURRENTLY IF EXISTS public.items_code_uidx;",
        ].join("\n"),
      });
      const dropProtectedDir = createFixtureDir({
        "053_drop_pk.sql": [
          "-- migration: no-transaction",
          "DROP INDEX CONCURRENTLY IF EXISTS public.items_pkey;",
        ].join("\n"),
      });
      try {
        await dbPool.query("CREATE TABLE items (id bigint PRIMARY KEY, code text, other text)");
        await dbPool.query("CREATE TABLE colliding_table (id int)");
        await dbPool.query("CREATE INDEX items_wrong_idx ON items (other)");
        await dbPool.query("INSERT INTO items (id, code) VALUES (1, 'dup'), (2, 'dup')");

        await expect(
          dbPool.query("CREATE UNIQUE INDEX CONCURRENTLY items_code_uidx ON items (code)"),
        ).rejects.toMatchObject({ code: "23505" });
        const invalidRow = await dbPool.query<{ oid: string; indisvalid: boolean }>(
          `SELECT c.oid::text AS oid, i.indisvalid
             FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
            WHERE c.relname = 'items_code_uidx'`,
        );
        expect(invalidRow.rows).toEqual([{ oid: expect.any(String), indisvalid: false }]);
        const invalidOid = invalidRow.rows[0]?.oid;

        await dbPool.query("DELETE FROM items WHERE id = 2");
        await runMigrations(dbPool, { migrationsDir: recoverDir });

        const recovered = await dbPool.query<{
          oid: string;
          indisvalid: boolean;
          indisready: boolean;
          indislive: boolean;
        }>(
          `SELECT c.oid::text AS oid, i.indisvalid, i.indisready, i.indislive
             FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
            WHERE c.relname = 'items_code_uidx'`,
        );
        expect(recovered.rows).toEqual([
          {
            oid: expect.any(String),
            indisvalid: true,
            indisready: true,
            indislive: true,
          },
        ]);
        expect(recovered.rows[0]?.oid).not.toBe(invalidOid);

        const wrongBefore = (
          await dbPool.query<{ oid: string }>(
            "SELECT oid::text AS oid FROM pg_class WHERE relname = 'items_wrong_idx'",
          )
        ).rows[0]?.oid;
        await expect(
          runMigrations(dbPool, { migrationsDir: mismatchIndexDir }),
        ).rejects.toMatchObject({ code: "db.index_definition_mismatch" });
        const wrongAfter = (
          await dbPool.query<{ oid: string }>(
            "SELECT oid::text AS oid FROM pg_class WHERE relname = 'items_wrong_idx'",
          )
        ).rows[0]?.oid;
        expect(wrongAfter).toBe(wrongBefore);

        await expect(
          runMigrations(dbPool, { migrationsDir: mismatchTableDir }),
        ).rejects.toMatchObject({ code: "db.index_definition_mismatch" });
        expect(
          (await dbPool.query("SELECT to_regclass('colliding_table') AS rel")).rows[0]?.rel,
        ).toBe("colliding_table");

        await runMigrations(dbPool, { migrationsDir: dropDir });
        expect(
          (await dbPool.query("SELECT to_regclass('items_code_uidx') AS rel")).rows[0]?.rel,
        ).toBeNull();
        await dbPool.query("DELETE FROM schema_migrations WHERE version = '052_drop_idx.sql'");
        await runMigrations(dbPool, { migrationsDir: dropDir });
        expect(
          (await dbPool.query("SELECT to_regclass('items_code_uidx') AS rel")).rows[0]?.rel,
        ).toBeNull();

        await expect(
          runMigrations(dbPool, { migrationsDir: dropProtectedDir }),
        ).rejects.toMatchObject({ code: "db.index_recovery_unsafe" });
        expect((await dbPool.query("SELECT to_regclass('items_pkey') AS rel")).rows[0]?.rel).toBe(
          "items_pkey",
        );
      } finally {
        rmSync(recoverDir, { recursive: true, force: true });
        rmSync(mismatchIndexDir, { recursive: true, force: true });
        rmSync(mismatchTableDir, { recursive: true, force: true });
        rmSync(dropDir, { recursive: true, force: true });
        rmSync(dropProtectedDir, { recursive: true, force: true });
        await dbPool.end();
      }
    });
  });

  it("refuses unsafe automatic removal under active builds and restricted progress visibility, while allowing concurrent writes", async () => {
    await withDisposableDatabase("active", async (dbUrl) => {
      const dbPool = productionTimeoutPool(dbUrl);
      const restrictedRole = `pr_agent_npriv_${randomUUID().replaceAll("-", "").slice(0, 8)}`;
      const restrictedPassword = randomUUID().replaceAll("-", "");
      const migDir = createFixtureDir({
        "049_active_idx.sql": [
          "-- migration: no-transaction",
          "CREATE INDEX CONCURRENTLY IF NOT EXISTS active_items_val_idx ON active_items (val);",
        ].join("\n"),
      });
      const snapshotClient = await dbPool.connect();
      const builderPool = disposablePool(dbUrl);
      const writerPool = productionTimeoutPool(dbUrl, 1);
      let restrictedPool: Pool | undefined;
      let buildPromise: Promise<unknown> | undefined;
      let snapshotOpen = false;
      try {
        await dbPool.query(
          `CREATE ROLE ${quoteDatabaseIdent(restrictedRole)} LOGIN PASSWORD '${restrictedPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE`,
        );
        await dbPool.query(
          `GRANT CONNECT ON DATABASE ${quoteDatabaseIdent(new URL(dbUrl).pathname.slice(1))} TO ${quoteDatabaseIdent(restrictedRole)}`,
        );
        await dbPool.query(
          `GRANT USAGE, CREATE ON SCHEMA public TO ${quoteDatabaseIdent(restrictedRole)}`,
        );
        await dbPool.query("CREATE TABLE active_items (id bigint PRIMARY KEY, val text)");
        await dbPool.query(
          `ALTER TABLE active_items OWNER TO ${quoteDatabaseIdent(restrictedRole)}`,
        );
        await dbPool.query("INSERT INTO active_items (id, val) VALUES (1, 'a'), (2, 'b')");

        await snapshotClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        snapshotOpen = true;
        await snapshotClient.query("SELECT count(*) FROM active_items");

        buildPromise = builderPool.query(
          "CREATE INDEX CONCURRENTLY active_items_val_idx ON active_items (val)",
        );

        await vi.waitFor(
          async () => {
            const prog = await dbPool.query<{ phase: string }>(
              "SELECT phase FROM pg_stat_progress_create_index WHERE datname = current_database()",
            );
            const idx = await dbPool.query<{ indisvalid: boolean }>(
              `SELECT i.indisvalid
                 FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
                WHERE c.relname = 'active_items_val_idx'`,
            );
            expect(prog.rows.length).toBeGreaterThan(0);
            expect(idx.rows[0]?.indisvalid).toBe(false);
          },
          { timeout: 15_000 },
        );

        await writerPool.query("INSERT INTO active_items (id, val) VALUES (3, 'c')");
        await writerPool.query("UPDATE active_items SET val = 'updated' WHERE id = 1");

        await expect(runMigrations(dbPool, { migrationsDir: migDir })).rejects.toMatchObject({
          code: "db.index_build_in_progress",
        });

        await dbPool.query(
          `GRANT ALL ON TABLE schema_migrations TO ${quoteDatabaseIdent(restrictedRole)}`,
        );

        const restrictedUrl = new URL(dbUrl);
        restrictedUrl.username = restrictedRole;
        restrictedUrl.password = restrictedPassword;
        restrictedPool = productionTimeoutPool(restrictedUrl.toString(), 1);

        await expect(
          runMigrations(restrictedPool, { migrationsDir: migDir }),
        ).rejects.toMatchObject({ code: "db.index_recovery_unsafe" });

        await snapshotClient.query("COMMIT");
        snapshotOpen = false;
        await buildPromise;

        const validBefore = (
          await dbPool.query<{ oid: string; indisvalid: boolean }>(
            `SELECT c.oid::text AS oid, i.indisvalid
               FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
              WHERE c.relname = 'active_items_val_idx'`,
          )
        ).rows[0];
        expect(validBefore?.indisvalid).toBe(true);

        await runMigrations(dbPool, { migrationsDir: migDir });
        const validAfter = (
          await dbPool.query<{ oid: string }>(
            "SELECT oid::text AS oid FROM pg_class WHERE relname = 'active_items_val_idx'",
          )
        ).rows[0];
        expect(validAfter?.oid).toBe(validBefore?.oid);
      } finally {
        if (snapshotOpen) {
          await snapshotClient.query("ROLLBACK").catch(() => undefined);
        }
        snapshotClient.release();
        if (buildPromise !== undefined) {
          await buildPromise.catch(() => undefined);
        }
        await restrictedPool?.end();
        await writerPool.end();
        await builderPool.end();
        await dbPool.query("DROP TABLE IF EXISTS active_items").catch(() => undefined);
        await dbPool.query("DROP TABLE IF EXISTS schema_migrations").catch(() => undefined);
        await dbPool
          .query(`DROP OWNED BY ${quoteDatabaseIdent(restrictedRole)}`)
          .catch(() => undefined);
        await dbPool
          .query(`DROP ROLE IF EXISTS ${quoteDatabaseIdent(restrictedRole)}`)
          .catch(() => undefined);
        rmSync(migDir, { recursive: true, force: true });
        await dbPool.end();
      }
    });
  });

  it("survives advisory lock contention past 10s without holding a blocking snapshot and serializes competing startups", async () => {
    await withDisposableDatabase("lock", async (dbUrl) => {
      const holderPool = disposablePool(dbUrl);
      const poolA = productionTimeoutPool(dbUrl, 2);
      const poolB = productionTimeoutPool(dbUrl, 2);
      const migDir = createFixtureDir({
        "049_concurrent_contended.sql": [
          "-- migration: no-transaction",
          "CREATE INDEX CONCURRENTLY IF NOT EXISTS contended_items_k_idx ON contended_items (k);",
        ].join("\n"),
      });
      const holder = await holderPool.connect();
      let lockHeld = false;
      try {
        await holder.query("CREATE TABLE contended_items (id bigint PRIMARY KEY, k text)");
        await holder.query("INSERT INTO contended_items (id, k) VALUES (1, 'x'), (2, 'y')");
        await holder.query("SELECT pg_advisory_lock(4785219)");
        lockHeld = true;

        const waiterA = runMigrations(poolA, { migrationsDir: migDir });
        const waiterB = runMigrations(poolB, { migrationsDir: migDir });

        await holder.query("SELECT pg_sleep(10.5)");

        const blockingSnapshots = await holder.query<{ count: number }>(
          `SELECT count(*)::int AS count
             FROM pg_stat_activity
            WHERE datname = current_database()
              AND pid <> pg_backend_pid()
              AND backend_xmin IS NOT NULL`,
        );
        expect(blockingSnapshots.rows[0]?.count).toBe(0);

        await holder.query("SELECT pg_advisory_unlock(4785219)");
        lockHeld = false;

        await Promise.all([waiterA, waiterB]);

        const migRows = await holder.query<{ version: string }>(
          "SELECT version FROM schema_migrations WHERE version = '049_concurrent_contended.sql'",
        );
        expect(migRows.rows).toHaveLength(1);
        const idx = await holder.query<{
          indisvalid: boolean;
          indisready: boolean;
          indislive: boolean;
        }>(
          `SELECT i.indisvalid, i.indisready, i.indislive
             FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
            WHERE c.relname = 'contended_items_k_idx'`,
        );
        expect(idx.rows).toEqual([{ indisvalid: true, indisready: true, indislive: true }]);
      } finally {
        if (lockHeld) {
          await holder.query("SELECT pg_advisory_unlock(4785219)").catch(() => undefined);
        }
        holder.release();
        await holderPool.end();
        await poolA.end();
        await poolB.end();
        rmSync(migDir, { recursive: true, force: true });
      }
    });
  });

  it("throws db.index_postcondition_failed immediately when the target table does not exist", async () => {
    await withDisposableDatabase("missing_tbl", async (dbUrl) => {
      const dbPool = productionTimeoutPool(dbUrl);
      const migDir = createFixtureDir({
        "049_missing_table.sql": [
          "-- migration: no-transaction",
          "CREATE INDEX CONCURRENTLY IF NOT EXISTS missing_tbl_idx ON nonexistent_table (val);",
        ].join("\n"),
      });
      try {
        await expect(runMigrations(dbPool, { migrationsDir: migDir })).rejects.toMatchObject({
          code: "db.index_postcondition_failed",
        });
      } finally {
        rmSync(migDir, { recursive: true, force: true });
        await dbPool.end();
      }
    });
  });
});

describe.skipIf(!hasDatabase)("partition-aware pg-boss index reconciliation (integration)", () => {
  it("builds and attaches concurrent child indexes on real pg-boss partitions, uses fast path without advisory lock, and reconciles new partitions", async () => {
    await withDisposableDatabase("pgboss_part", async (dbUrl) => {
      const dbPool = productionTimeoutPool(dbUrl, 4);
      const lockHolderPool = disposablePool(dbUrl);
      const cfg = makeTestConfig({ runtime: { databaseUrl: dbUrl, role: "web" } });
      const boss = await createStartedBoss(cfg);
      const lockClient = await lockHolderPool.connect();
      let lockHeld = false;
      try {
        await ensureAgentQueues(boss, cfg, dbPool);

        const parentRows = await dbPool.query<{
          oid: string;
          relkind: string;
          indisvalid: boolean;
          indisready: boolean;
          indislive: boolean;
        }>(
          `SELECT c.oid::text AS oid, c.relkind::text AS relkind,
                  i.indisvalid, i.indisready, i.indislive
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_index i ON i.indexrelid = c.oid
            WHERE n.nspname = 'pgboss' AND c.relname = 'job_name_singleton_key_idx'`,
        );
        expect(parentRows.rows).toEqual([
          expect.objectContaining({
            relkind: "I",
            indisvalid: true,
            indisready: true,
            indislive: true,
          }),
        ]);

        const expectedCommonChild = deterministicPgBossChildIndexName("pgboss", "job_common");
        const attachedRows = await dbPool.query<{
          relname: string;
          indisvalid: boolean;
          indisready: boolean;
          indislive: boolean;
        }>(
          `SELECT c.relname, i.indisvalid, i.indisready, i.indislive
             FROM pg_inherits inh
             JOIN pg_class c ON c.oid = inh.inhrelid
             JOIN pg_index i ON i.indexrelid = c.oid
            WHERE inh.inhparent = $1::oid`,
          [parentRows.rows[0]!.oid],
        );
        expect(attachedRows.rows).toEqual([
          {
            relname: expectedCommonChild,
            indisvalid: true,
            indisready: true,
            indislive: true,
          },
        ]);

        await lockClient.query("SELECT pg_advisory_lock($1)", [PG_BOSS_INDEX_ADVISORY_LOCK_KEY]);
        lockHeld = true;
        await ensureJobNameSingletonKeyIndex(dbPool, {
          advisoryLock: { waitTimeoutMs: 50 },
        });
        await lockClient.query("SELECT pg_advisory_unlock($1)", [PG_BOSS_INDEX_ADVISORY_LOCK_KEY]);
        lockHeld = false;

        await boss.createQueue("extra-partitioned-queue", { partition: true });
        await ensureJobNameSingletonKeyIndex(dbPool);

        const partCount = await dbPool.query<{ count: number }>(
          `SELECT count(*)::int AS count
             FROM pg_inherits inh
             JOIN pg_class p ON p.oid = inh.inhparent
             JOIN pg_namespace n ON n.oid = p.relnamespace
            WHERE n.nspname = 'pgboss' AND p.relname = 'job'`,
        );
        expect(partCount.rows[0]?.count).toBeGreaterThanOrEqual(2);

        const attachedAfter = await dbPool.query<{ count: number }>(
          `SELECT count(*)::int AS count
             FROM pg_inherits inh
             JOIN pg_index i ON i.indexrelid = inh.inhrelid
            WHERE inh.inhparent = $1::oid
              AND i.indisvalid AND i.indisready AND i.indislive`,
          [parentRows.rows[0]!.oid],
        );
        expect(attachedAfter.rows[0]?.count).toBe(partCount.rows[0]?.count);
      } finally {
        if (lockHeld) {
          await lockClient
            .query("SELECT pg_advisory_unlock($1)", [PG_BOSS_INDEX_ADVISORY_LOCK_KEY])
            .catch(() => undefined);
        }
        lockClient.release();
        await lockHolderPool.end();
        await stopBoss(boss, 1_000).catch(() => undefined);
        await dbPool.end();
      }
    });
  });

  it("recovers an interrupted ON ONLY parent shell, reuses valid unattached child indexes, and rejects subpartitioned layouts", async () => {
    await withDisposableDatabase("pgboss_recover", async (dbUrl) => {
      const dbPool = productionTimeoutPool(dbUrl, 4);
      try {
        await dbPool.query("CREATE SCHEMA pgboss");
        await dbPool.query(
          `CREATE TABLE pgboss.job (
             name text NOT NULL,
             singleton_key text
           ) PARTITION BY LIST (name)`,
        );
        await dbPool.query("CREATE TABLE pgboss.job_a PARTITION OF pgboss.job FOR VALUES IN ('a')");
        await dbPool.query("CREATE TABLE pgboss.job_b PARTITION OF pgboss.job FOR VALUES IN ('b')");
        await dbPool.query(
          "INSERT INTO pgboss.job (name, singleton_key) VALUES ('a', 'k1'), ('b', 'k2')",
        );

        await dbPool.query(
          `CREATE INDEX job_name_singleton_key_idx
             ON ONLY pgboss.job (name, singleton_key)
             WHERE singleton_key IS NOT NULL`,
        );
        await dbPool.query(
          `CREATE INDEX CONCURRENTLY manual_existing_job_a_idx
             ON pgboss.job_a (name, singleton_key)
             WHERE singleton_key IS NOT NULL`,
        );

        await ensureJobNameSingletonKeyIndex(dbPool);

        const parentState = await dbPool.query<{ oid: string; indisvalid: boolean }>(
          `SELECT c.oid::text AS oid, i.indisvalid
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_index i ON i.indexrelid = c.oid
            WHERE n.nspname = 'pgboss' AND c.relname = 'job_name_singleton_key_idx'`,
        );
        expect(parentState.rows[0]?.indisvalid).toBe(true);

        const attachedNames = await dbPool.query<{ relname: string }>(
          `SELECT c.relname
             FROM pg_inherits inh
             JOIN pg_class c ON c.oid = inh.inhrelid
            WHERE inh.inhparent = $1::oid
            ORDER BY c.relname`,
          [parentState.rows[0]!.oid],
        );
        expect(attachedNames.rows.map((r) => r.relname)).toEqual(
          [
            "manual_existing_job_a_idx",
            deterministicPgBossChildIndexName("pgboss", "job_b"),
          ].toSorted(),
        );

        await dbPool.query(
          "CREATE TABLE pgboss.job_nested PARTITION OF pgboss.job FOR VALUES IN ('c') PARTITION BY HASH (singleton_key)",
        );
        await expect(ensureJobNameSingletonKeyIndex(dbPool)).rejects.toMatchObject({
          code: "db.unsupported_partition_layout",
        });
      } finally {
        await dbPool.end();
      }
    });
  });

  it("supports ordinary non-partitioned pgboss.job tables and retries transient 55P03 contention on ATTACH PARTITION", async () => {
    await withDisposableDatabase("pgboss_ord_retry", async (dbUrl) => {
      const dbPool = productionTimeoutPool(dbUrl, 4);
      const blockerPool = disposablePool(dbUrl);
      const blocker = await blockerPool.connect();
      let txOpen = false;
      try {
        await dbPool.query("CREATE SCHEMA pgboss");
        await dbPool.query("CREATE TABLE pgboss.job (name text NOT NULL, singleton_key text)");
        await dbPool.query("INSERT INTO pgboss.job (name, singleton_key) VALUES ('a', 'k1')");

        await ensureJobNameSingletonKeyIndex(dbPool);

        const ordinaryState = await dbPool.query<{ relkind: string; indisvalid: boolean }>(
          `SELECT c.relkind::text AS relkind, i.indisvalid
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_index i ON i.indexrelid = c.oid
            WHERE n.nspname = 'pgboss' AND c.relname = 'job_name_singleton_key_idx'`,
        );
        expect(ordinaryState.rows).toEqual([{ relkind: "i", indisvalid: true }]);

        await dbPool.query("DROP TABLE pgboss.job");
        await dbPool.query(
          "CREATE TABLE pgboss.job (name text NOT NULL, singleton_key text) PARTITION BY LIST (name)",
        );
        await dbPool.query(
          "CREATE TABLE pgboss.job_p1 PARTITION OF pgboss.job FOR VALUES IN ('a')",
        );
        await dbPool.query(
          `CREATE INDEX job_name_singleton_key_idx
             ON ONLY pgboss.job (name, singleton_key)
             WHERE singleton_key IS NOT NULL`,
        );
        const childName = deterministicPgBossChildIndexName("pgboss", "job_p1");
        await dbPool.query(
          `CREATE INDEX CONCURRENTLY ${quoteDatabaseIdent(childName)}
             ON pgboss.job_p1 (name, singleton_key)
             WHERE singleton_key IS NOT NULL`,
        );

        await blocker.query("BEGIN");
        txOpen = true;
        await blocker.query("LOCK TABLE pgboss.job IN SHARE UPDATE EXCLUSIVE MODE");

        const releaseTimer = setTimeout(() => {
          void blocker
            .query("COMMIT")
            .then(() => {
              txOpen = false;
            })
            .catch(() => undefined);
        }, 2_300);

        try {
          await ensureJobNameSingletonKeyIndex(dbPool, {
            metadataLockRetries: 3,
            metadataLockRetryBaseDelayMs: 250,
          });
        } finally {
          clearTimeout(releaseTimer);
        }

        const parentAfter = await dbPool.query<{ indisvalid: boolean }>(
          `SELECT i.indisvalid
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_index i ON i.indexrelid = c.oid
            WHERE n.nspname = 'pgboss' AND c.relname = 'job_name_singleton_key_idx'`,
        );
        expect(parentAfter.rows[0]?.indisvalid).toBe(true);
      } finally {
        if (txOpen) {
          await blocker.query("ROLLBACK").catch(() => undefined);
        }
        blocker.release();
        await blockerPool.end();
        await dbPool.end();
      }
    });

    it("applies migrations 001..060 and pg-boss index helper under a non-superuser DB-owner role", async () => {
      const roleName = `pr_agent_nosuper_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
      const dbName = `pr_agent_nosuper_db_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
      const rolePassword = `pw_${randomUUID().replaceAll("-", "")}`;
      const adminPool = integrationPool();
      const baseUrl = new URL(connectionStringForDatabase(process.env.DATABASE_URL ?? "", dbName));
      let rolePool: Pool | undefined;
      try {
        await adminPool.query(
          `CREATE ROLE ${quoteDatabaseIdent(roleName)} LOGIN PASSWORD '${rolePassword}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`,
        );
        await adminPool.query(
          `CREATE DATABASE ${quoteDatabaseIdent(dbName)} OWNER ${quoteDatabaseIdent(roleName)}`,
        );
        baseUrl.username = roleName;
        baseUrl.password = rolePassword;
        rolePool = disposablePool(baseUrl.toString());
        await runMigrations(rolePool);
        const { rows: priv } = await rolePool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
          "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user",
        );
        expect(priv).toEqual([{ rolsuper: false, rolbypassrls: false }]);
        const { rows: migs } = await rolePool.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM schema_migrations",
        );
        expect(Number(migs[0]?.count ?? 0)).toBe(EXPECTED_MIGRATIONS.length);
      } finally {
        await rolePool?.end();
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [dbName],
        );
        await adminPool.query(`DROP DATABASE IF EXISTS ${quoteDatabaseIdent(dbName)}`);
        await adminPool.query(`DROP ROLE IF EXISTS ${quoteDatabaseIdent(roleName)}`);
        await adminPool.end();
      }
    });
  });
});
