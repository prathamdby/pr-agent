import type { Pool, PoolClient } from "pg";
import type { Config } from "../settings/index.ts";
import { logWarn } from "../evlog.ts";
import { errorMessage } from "../errors/appError.ts";

const FEEDBACK_BUDGET_MS = 500;

export type AgentEventInsertRow = {
  readonly workItemId?: string | null;
  readonly installationId?: number | null;
  readonly owner?: string | null;
  readonly repo?: string | null;
  readonly prNumber?: number | null;
  readonly sessionRole?: string | null;
  readonly eventKind: string;
  readonly phase?: string | null;
  readonly checkpointId?: string | null;
  readonly toolName?: string | null;
  readonly provider?: string | null;
  readonly model?: string | null;
  readonly ok?: boolean | null;
  readonly failureCode?: string | null;
  readonly detail?: Readonly<Record<string, unknown>>;
};

export async function appendAgentEvents(
  client: Pool | PoolClient,
  rows: readonly AgentEventInsertRow[],
) {
  if (rows.length === 0) return;

  const values: unknown[] = [];
  const placeholders = rows.map((row, index) => {
    const base = index * 15;
    values.push(
      row.workItemId ?? null,
      row.installationId ?? null,
      row.owner ?? null,
      row.repo ?? null,
      row.prNumber ?? null,
      row.sessionRole ?? null,
      row.eventKind,
      row.phase ?? null,
      row.checkpointId ?? null,
      row.toolName ?? null,
      row.provider ?? null,
      row.model ?? null,
      row.ok ?? null,
      row.failureCode ?? null,
      JSON.stringify(row.detail ?? {}),
    );
    return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11},$${base + 12},$${base + 13},$${base + 14},$${base + 15}::jsonb)`;
  });

  await client.query(
    `INSERT INTO agent_events (
       work_item_id, installation_id, owner, repo, pr_number,
       session_role, event_kind, phase, checkpoint_id, tool_name,
       provider, model, ok, failure_code, detail
     ) VALUES ${placeholders.join(", ")}`,
    values,
  );
}

export function safeAppendAgentEvents(
  client: Pool | PoolClient,
  cfg: Pick<Config, "agentEvents">,
  rows: readonly AgentEventInsertRow[],
) {
  if (!cfg.agentEvents.enabled || rows.length === 0) return;
  void appendAgentEvents(client, rows).catch((error) => {
    logWarn("agent_events_append_failed", {
      count: rows.length,
      eventKinds: rows.map((row) => row.eventKind),
      message: errorMessage(error),
    });
  });
}

export type AgentFeedbackInsert = {
  readonly deliveryKey: string | null;
  readonly groupKey: string;
  readonly workItemId: string;
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly executionId?: string;
  readonly attemptCount?: number;
  readonly sessionRole: string;
  readonly specialist?: string;
  readonly provider: string;
  readonly model: string;
  readonly toolCallId: string | null;
  readonly obstacle: "tool" | "prompt" | "input" | "instruction";
  readonly subject: string;
  readonly intent: string;
  readonly problem: string;
  readonly expected: string;
  readonly severity: "blocked" | "degraded" | "noise";
};

function isPoolClient(db: Pool | PoolClient): db is PoolClient {
  return "release" in db && typeof db.release === "function";
}

function rejectAfter(ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error("obstacle_report_budget"));
    }, ms);
  });
  return {
    promise,
    cancel: () => {
      if (timer != null) clearTimeout(timer);
    },
  };
}

async function withFeedbackClient<T>(
  db: Pool | PoolClient,
  run: (client: Pool | PoolClient) => Promise<T>,
): Promise<T> {
  if (isPoolClient(db)) {
    const budget = rejectAfter(FEEDBACK_BUDGET_MS);
    try {
      return await Promise.race([run(db), budget.promise]);
    } finally {
      budget.cancel();
    }
  }
  const budget = rejectAfter(FEEDBACK_BUDGET_MS);
  const connected = db.connect();
  let client: PoolClient;
  try {
    client = await Promise.race([connected, budget.promise]);
  } catch (error) {
    void connected
      .then((late) => {
        late.release();
      })
      .catch(() => undefined);
    throw error;
  } finally {
    budget.cancel();
  }
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('statement_timeout', $1, true)", [
      `${FEEDBACK_BUDGET_MS}ms`,
    ]);
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch((rollbackError) => {
      logWarn("agent_feedback_rollback_failed", { message: errorMessage(rollbackError) });
    });
    throw error;
  } finally {
    client.release();
  }
}

export async function insertAgentFeedback(db: Pool | PoolClient, row: AgentFeedbackInsert) {
  await withFeedbackClient(db, (client) =>
    client.query(
      `INSERT INTO agent_feedback (
         delivery_key, group_key, work_item_id, installation_id, owner, repo, pr_number,
         execution_id, attempt_count, session_role, specialist, provider, model, tool_call_id,
         obstacle, subject, intent, problem, expected, severity
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9, $10, $11, $12, $13, $14,
         $15, $16, $17, $18, $19, $20
       )
       ON CONFLICT (delivery_key) WHERE delivery_key IS NOT NULL DO NOTHING`,
      [
        row.deliveryKey,
        row.groupKey,
        row.workItemId,
        row.installationId,
        row.owner,
        row.repo,
        row.prNumber,
        row.executionId ?? null,
        row.attemptCount ?? null,
        row.sessionRole,
        row.specialist ?? null,
        row.provider,
        row.model,
        row.toolCallId,
        row.obstacle,
        row.subject,
        row.intent,
        row.problem,
        row.expected,
        row.severity,
      ],
    ),
  );
}
