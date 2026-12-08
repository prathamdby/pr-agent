import type { Pool } from "pg";

export const oracleResource = "oracle/repo#1";
export const oracleHead = "a".repeat(40);
export const oracleOtherHead = "b".repeat(40);

export function oracleId(number: number) {
  return `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
}

export async function insertOracleWork(
  db: Pool,
  options: {
    readonly id: string;
    readonly type?: string;
    readonly status?: string;
    readonly cancel?: boolean;
    readonly old?: boolean;
    readonly resource?: string;
    readonly payload?: unknown;
    readonly source?: string;
    readonly reviewLens?: string;
  },
) {
  const old = options.old ?? true;
  await db.query(
    `INSERT INTO agent_work_items
       (id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens,
        resource_key, payload, created_at, started_at, cancel_requested_at)
     VALUES ($1,$2,$3,$4,'oracle','repo',1,1,$5,$6,$7,$8::jsonb,
             CASE WHEN $9 THEN '2020-01-01'::timestamptz ELSE now() END,
             CASE WHEN $4 = 'running' THEN
               CASE WHEN $9 THEN '2020-01-01'::timestamptz ELSE now() END END,
             CASE WHEN $10 THEN now() END)`,
    [
      options.id,
      options.type ?? "review",
      options.source ?? "slash",
      options.status ?? "running",
      oracleHead,
      options.reviewLens ?? "review",
      options.resource ?? oracleResource,
      JSON.stringify(options.payload ?? {}),
      old,
      options.cancel ?? false,
    ],
  );
}
