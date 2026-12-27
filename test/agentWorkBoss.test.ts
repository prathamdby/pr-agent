import { describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import type { PgBoss } from "pg-boss";

const pgBossHarness = vi.hoisted(() => ({
  start: vi.fn(async () => undefined),
  stop: vi.fn(
    async (_options?: { close?: boolean; graceful?: boolean; timeout?: number }) => undefined,
  ),
}));

vi.mock("pg-boss", () => ({
  PgBoss: class {
    on() {}
    start(): Promise<void> {
      return pgBossHarness.start();
    }
    stop(options?: { close?: boolean; graceful?: boolean; timeout?: number }): Promise<void> {
      return pgBossHarness.stop(options);
    }
  },
}));

vi.mock("../src/evlog.ts", () => ({
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
}));

import { logError, logWarn } from "../src/evlog.ts";
import { AppError, errorCode } from "../src/errors/appError.ts";
import {
  PG_BOSS_INDEX_ADVISORY_LOCK_KEY,
  bossConstructorOptions,
  createPgBossEventGate,
  createStartedBoss,
  deterministicPgBossChildIndexName,
  ensureAgentQueues,
  ensureJobNameSingletonKeyIndex,
  retireCodeIndexBuildQueue,
  retireLeftoverCiRefreshQueues,
} from "../src/agentWork/boss.ts";
import {
  ACK_DEAD_LETTER_QUEUE,
  ACK_QUEUE,
  ASK_DEAD_LETTER_QUEUE,
  ASK_QUEUE,
  CI_PROJECTION_DEAD_LETTER_QUEUE,
  CI_PROJECTION_QUEUE,
  DESCRIPTION_DEAD_LETTER_QUEUE,
  DESCRIPTION_QUEUE,
  REVIEW_DEAD_LETTER_QUEUE,
  REVIEW_QUEUE,
  TRIAGE_DEAD_LETTER_QUEUE,
  TRIAGE_QUEUE,
  VERIFICATION_DEAD_LETTER_QUEUE,
  VERIFICATION_QUEUE,
} from "../src/settings/index.ts";
import { makeTestConfig } from "./helpers/config.ts";

function makeValidJobIndexRow(overrides?: Record<string, unknown>) {
  return {
    rel_oid: "200",
    schema_name: "pgboss",
    rel_name: "job_name_singleton_key_idx",
    relkind: "i",
    table_oid: "100",
    table_schema: "pgboss",
    table_name: "job",
    access_method: "btree",
    is_unique: false,
    is_valid: true,
    is_ready: true,
    is_live: true,
    is_primary: false,
    nulls_not_distinct: false,
    total_atts: 2,
    key_atts: 2,
    has_expressions: false,
    predicate_expr: "(singleton_key IS NOT NULL)",
    key_columns: [
      {
        pos: 1,
        attnum: 1,
        attname: "name",
        indoption: 0,
        isDefaultOpclass: true,
        hasNonDefaultCollation: false,
      },
      {
        pos: 2,
        attnum: 2,
        attname: "singleton_key",
        indoption: 0,
        isDefaultOpclass: true,
        hasNonDefaultCollation: false,
      },
    ],
    has_constraint: false,
    is_attached_partition: false,
    has_attached_children: false,
    ...overrides,
  };
}

function makeFastPathValidPool(relkind: "r" | "p" = "r") {
  const connect = vi.fn();
  const query = vi.fn(async (sql: string) => {
    if (
      !sql.includes("AS rel_oid") &&
      !sql.includes("AS index_oid") &&
      sql.includes("AS table_oid")
    ) {
      return {
        rows: [{ table_oid: "100", schema_name: "pgboss", table_name: "job", relkind }],
      };
    }
    if (sql.includes("AS rel_oid")) {
      return {
        rows: [
          makeValidJobIndexRow({
            relkind: relkind === "p" ? "I" : "i",
          }),
        ],
      };
    }
    if (
      !sql.includes("AS rel_oid") &&
      !sql.includes("AS index_oid") &&
      sql.includes("inh.inhparent = $1::oid")
    ) {
      return {
        rows: [{ oid: "101", schema_name: "pgboss", rel_name: "job_common", relkind: "r" }],
      };
    }
    if (sql.includes("AS index_oid")) {
      return {
        rows: [
          {
            index_oid: "201",
            table_oid: "101",
            is_valid: true,
            is_ready: true,
            is_live: true,
          },
        ],
      };
    }
    return { rows: [] };
  });
  return {
    pool: { query, connect } as unknown as Pool,
    query,
    connect,
  };
}

describe("bossConstructorOptions", () => {
  it("keeps pg-boss maintenance on the worker role", () => {
    expect(
      bossConstructorOptions(
        makeTestConfig({ runtime: { databaseUrl: "postgres://test", role: "worker" } }),
      ),
    ).toMatchObject({
      schedule: true,
      supervise: true,
      max: 8,
      flowIntervalSeconds: 3600,
      bamIntervalSeconds: 600,
      queueCacheIntervalSeconds: 300,
      cronWorkerIntervalSeconds: 45,
      cronMonitorIntervalSeconds: 45,
      notifyHeartbeatIntervalMs: 60_000,
    });
  });

  it("disables pg-boss maintenance on the web role", () => {
    expect(
      bossConstructorOptions(
        makeTestConfig({ runtime: { databaseUrl: "postgres://test", role: "web" } }),
      ),
    ).toMatchObject({
      schedule: false,
      supervise: false,
      max: 4,
      flowIntervalSeconds: 3600,
      bamIntervalSeconds: 600,
      queueCacheIntervalSeconds: 300,
      cronWorkerIntervalSeconds: 45,
      cronMonitorIntervalSeconds: 45,
      notifyHeartbeatIntervalMs: 60_000,
    });
  });
});

describe("createPgBossEventGate", () => {
  it("reports the first occurrence per key and counts repeats until the window rolls", () => {
    const gate = createPgBossEventGate(60_000);

    expect(gate("ECONNRESET", 0)).toBe(0);
    expect(gate("ECONNRESET", 1_000)).toBeNull();
    expect(gate("ECONNRESET", 59_000)).toBeNull();
    expect(gate("other", 59_000)).toBe(0);

    expect(gate("ECONNRESET", 60_000)).toBe(2);
    expect(gate("ECONNRESET", 61_000)).toBeNull();
    expect(gate("ECONNRESET", 120_000)).toBe(1);
  });

  it("evicts oldest keys when cardinality exceeds the configured cap", () => {
    const gate = createPgBossEventGate(60_000, 3);

    expect(gate("k1", 0)).toBe(0);
    expect(gate("k2", 1)).toBe(0);
    expect(gate("k3", 2)).toBe(0);
    expect(gate("k4", 3)).toBe(0);
    expect(gate("k2", 4)).toBeNull();
    expect(gate("k1", 5)).toBe(0);
  });
});

describe("ensureAgentQueues", () => {
  it("creates all DLQs concurrently before starting any parent queue", async () => {
    const deadLetterQueues = [
      ACK_DEAD_LETTER_QUEUE,
      REVIEW_DEAD_LETTER_QUEUE,
      ASK_DEAD_LETTER_QUEUE,
      DESCRIPTION_DEAD_LETTER_QUEUE,
      TRIAGE_DEAD_LETTER_QUEUE,
      VERIFICATION_DEAD_LETTER_QUEUE,
      CI_PROJECTION_DEAD_LETTER_QUEUE,
    ];
    const parentQueues = [
      ACK_QUEUE,
      REVIEW_QUEUE,
      ASK_QUEUE,
      DESCRIPTION_QUEUE,
      TRIAGE_QUEUE,
      VERIFICATION_QUEUE,
      CI_PROJECTION_QUEUE,
    ];

    type Deferred = {
      readonly name: string;
      readonly options: unknown;
      readonly resolve: () => void;
    };
    const started: Deferred[] = [];
    let onStarted: () => void = () => undefined;
    const createQueue = vi.fn((name: string, options: unknown) => {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => {
        resolve = res;
      });
      started.push({ name, options, resolve });
      onStarted();
      return promise;
    });
    const boss = {
      createQueue,
      updateQueue: vi.fn(async () => undefined),
      getQueue: vi.fn(async () => ({ policy: "standard", notify: true })),
      getQueueStats: vi.fn(async () => [{ queuedCount: 0, activeCount: 0, deferredCount: 0 }]),
      deleteQueue: vi.fn(async () => undefined),
    } as unknown as PgBoss;
    const cfg = makeTestConfig();
    const { pool } = makeFastPathValidPool("p");

    const deadLettersStarted = new Promise<void>((resolve) => {
      onStarted = () => {
        if (started.length >= deadLetterQueues.length) resolve();
      };
    });
    const ensurePromise = ensureAgentQueues(boss, cfg, pool);

    await deadLettersStarted;
    expect(started.map((entry) => entry.name)).toEqual(deadLetterQueues);
    expect(started.some((entry) => parentQueues.includes(entry.name))).toBe(false);

    const parentsStarted = new Promise<void>((resolve) => {
      onStarted = () => {
        if (started.length >= deadLetterQueues.length + parentQueues.length) resolve();
      };
      if (started.length >= deadLetterQueues.length + parentQueues.length) resolve();
    });
    for (const entry of started) {
      entry.resolve();
    }

    await parentsStarted;
    const parentStarted = started.slice(deadLetterQueues.length);
    expect(parentStarted.map((entry) => entry.name)).toEqual(parentQueues);
    expect(parentStarted.map((entry) => entry.options)).toEqual([
      expect.objectContaining({ policy: "standard", deadLetter: ACK_DEAD_LETTER_QUEUE }),
      expect.objectContaining({ policy: "standard", deadLetter: REVIEW_DEAD_LETTER_QUEUE }),
      expect.objectContaining({ policy: "standard", deadLetter: ASK_DEAD_LETTER_QUEUE }),
      expect.objectContaining({
        policy: "standard",
        deadLetter: DESCRIPTION_DEAD_LETTER_QUEUE,
      }),
      expect.objectContaining({ policy: "standard", deadLetter: TRIAGE_DEAD_LETTER_QUEUE }),
      expect.objectContaining({
        policy: "standard",
        deadLetter: VERIFICATION_DEAD_LETTER_QUEUE,
      }),
      expect.objectContaining({
        policy: "standard",
        deadLetter: CI_PROJECTION_DEAD_LETTER_QUEUE,
      }),
    ]);

    for (const entry of parentStarted) {
      entry.resolve();
    }

    await ensurePromise;
    expect(started).toHaveLength(deadLetterQueues.length + parentQueues.length);
  });

  it("logs an error when a leased queue kept a non-standard policy", async () => {
    const createQueue = vi.fn(async () => undefined);
    const policies: Record<string, string> = {
      [REVIEW_QUEUE]: "key_strict_fifo",
      [DESCRIPTION_QUEUE]: "standard",
      [TRIAGE_QUEUE]: "standard",
      [VERIFICATION_QUEUE]: "standard",
    };
    const boss = {
      createQueue,
      updateQueue: vi.fn(async () => undefined),
      getQueue: vi.fn(async (name: string) => ({
        policy: policies[name] ?? "standard",
        notify: true,
      })),
      getQueueStats: vi.fn(async () => [{ queuedCount: 0, activeCount: 0, deferredCount: 0 }]),
      deleteQueue: vi.fn(async () => undefined),
    } as unknown as PgBoss;

    await ensureAgentQueues(boss, makeTestConfig(), makeFastPathValidPool("p").pool);

    expect(vi.mocked(logError)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logError)).toHaveBeenCalledWith("agent_queue_policy_mismatch", {
      queue: REVIEW_QUEUE,
      policy: "key_strict_fifo",
    });
  });

  function makeBasicBoss(): PgBoss {
    return {
      createQueue: vi.fn(async () => undefined),
      updateQueue: vi.fn(async () => undefined),
      getQueue: vi.fn(async () => ({ policy: "standard", notify: true })),
      getQueueStats: vi.fn(async () => [{ queuedCount: 0, activeCount: 0, deferredCount: 0 }]),
      deleteQueue: vi.fn(async () => undefined),
    } as unknown as PgBoss;
  }

  function matchingQueue(name: string) {
    const cfg = makeTestConfig();
    const dlq = name.endsWith("-dead");
    if (dlq) {
      return {
        name,
        policy: "standard",
        retryLimit: 0,
        retryDelay: 0,
        retryBackoff: false,
        deleteAfterSeconds: cfg.queue.deleteAfterSeconds,
        retentionSeconds: cfg.queue.retentionSeconds,
        notify: false,
      };
    }
    return {
      name,
      policy: "standard",
      retryLimit: cfg.queue.retryLimit,
      retryDelay: cfg.queue.retryDelaySeconds,
      retryBackoff: true,
      retryDelayMax: cfg.queue.retryDelayMaxSeconds,
      expireInSeconds: cfg.queue.expireInSeconds,
      heartbeatSeconds: cfg.queue.heartbeatSeconds,
      retentionSeconds: cfg.queue.retentionSeconds,
      deleteAfterSeconds: cfg.queue.deleteAfterSeconds,
      notify: true,
    };
  }

  const deadLetterByQueue = new Map<string, string>([
    [ACK_QUEUE, ACK_DEAD_LETTER_QUEUE],
    [REVIEW_QUEUE, REVIEW_DEAD_LETTER_QUEUE],
    [ASK_QUEUE, ASK_DEAD_LETTER_QUEUE],
    [DESCRIPTION_QUEUE, DESCRIPTION_DEAD_LETTER_QUEUE],
    [TRIAGE_QUEUE, TRIAGE_DEAD_LETTER_QUEUE],
    [VERIFICATION_QUEUE, VERIFICATION_DEAD_LETTER_QUEUE],
    [CI_PROJECTION_QUEUE, CI_PROJECTION_DEAD_LETTER_QUEUE],
  ]);

  it("skips updateQueue when all queue options already match", async () => {
    const updateQueue = vi.fn(async () => undefined);
    const getQueue = vi.fn(async (name: string) => {
      const base = matchingQueue(name);
      const deadLetter = deadLetterByQueue.get(name);
      return deadLetter == null ? base : { ...base, deadLetter };
    });
    const boss = {
      createQueue: vi.fn(async () => undefined),
      updateQueue,
      getQueue,
      getQueueStats: vi.fn(async () => [{ queuedCount: 0, activeCount: 0, deferredCount: 0 }]),
      deleteQueue: vi.fn(async () => undefined),
    } as unknown as PgBoss;

    await ensureAgentQueues(boss, makeTestConfig(), makeFastPathValidPool("p").pool);

    expect(getQueue).toHaveBeenCalledWith(REVIEW_DEAD_LETTER_QUEUE);
    expect(getQueue).toHaveBeenCalledWith(REVIEW_QUEUE);
    expect(updateQueue).not.toHaveBeenCalled();
  });

  it("repairs only drifted queue and DLQ options without policy or partition", async () => {
    const cfg = makeTestConfig();
    const updateQueue = vi.fn(async () => undefined);
    const getQueue = vi.fn(async (name: string) => {
      const base = matchingQueue(name);
      if (name === REVIEW_QUEUE) {
        return {
          ...base,
          retryLimit: cfg.queue.retryLimit + 3,
          expireInSeconds: cfg.queue.expireInSeconds + 30,
          heartbeatSeconds: cfg.queue.heartbeatSeconds + 5,
          deadLetter: "wrong-dead",
          notify: false,
        };
      }
      if (name === ASK_QUEUE) {
        return {
          ...base,
          deadLetter: deadLetterByQueue.get(name),
          notify: false,
        };
      }
      if (name === REVIEW_DEAD_LETTER_QUEUE) {
        return {
          ...base,
          retentionSeconds: cfg.queue.retentionSeconds + 60,
          deleteAfterSeconds: cfg.queue.deleteAfterSeconds + 60,
        };
      }
      const deadLetter = deadLetterByQueue.get(name);
      return deadLetter == null ? base : { ...base, deadLetter };
    });
    const boss = {
      createQueue: vi.fn(async () => undefined),
      updateQueue,
      getQueue,
      getQueueStats: vi.fn(async () => [{ queuedCount: 0, activeCount: 0, deferredCount: 0 }]),
      deleteQueue: vi.fn(async () => undefined),
    } as unknown as PgBoss;

    await ensureAgentQueues(boss, cfg, makeFastPathValidPool("p").pool);

    expect(updateQueue).toHaveBeenCalledTimes(3);
    expect(updateQueue).toHaveBeenCalledWith(REVIEW_QUEUE, {
      retryLimit: cfg.queue.retryLimit,
      expireInSeconds: cfg.queue.expireInSeconds,
      heartbeatSeconds: cfg.queue.heartbeatSeconds,
      deadLetter: REVIEW_DEAD_LETTER_QUEUE,
      notify: true,
    });
    expect(updateQueue).toHaveBeenCalledWith(ASK_QUEUE, { notify: true });
    expect(updateQueue).toHaveBeenCalledWith(REVIEW_DEAD_LETTER_QUEUE, {
      retentionSeconds: cfg.queue.retentionSeconds,
      deleteAfterSeconds: cfg.queue.deleteAfterSeconds,
    });
  });

  it("rejects queue startup when job index creation is denied", async () => {
    const denied = Object.assign(new Error("permission denied for schema pgboss"), {
      code: "42501",
    });
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
        if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: true }] };
        if (
          !sql.includes("AS rel_oid") &&
          !sql.includes("AS index_oid") &&
          sql.includes("AS table_oid")
        ) {
          return {
            rows: [{ table_oid: "100", schema_name: "pgboss", table_name: "job", relkind: "p" }],
          };
        }
        if (sql.includes("current_setting")) {
          return { rows: [{ statement_timeout: "30s", lock_timeout: "10s" }] };
        }
        if (sql.includes("set_config")) return { rows: [] };
        if (sql.includes("ON ONLY pgboss.job")) throw denied;
        return { rows: [] };
      }),
      release: vi.fn(),
    } as unknown as PoolClient;
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (
          !sql.includes("AS rel_oid") &&
          !sql.includes("AS index_oid") &&
          sql.includes("AS table_oid")
        ) {
          return {
            rows: [{ table_oid: "100", schema_name: "pgboss", table_name: "job", relkind: "p" }],
          };
        }
        return { rows: [] };
      }),
      connect: vi.fn(async () => client),
    } as unknown as Pool;

    await expect(ensureAgentQueues(makeBasicBoss(), makeTestConfig(), pool)).rejects.toBe(denied);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it("reads only a string code from an error", () => {
    expect(errorCode(Object.assign(new Error("duplicate"), { code: "42P07" }))).toBe("42P07");
    expect(errorCode(Object.assign(new Error("numeric"), { code: 42 }))).toBeUndefined();
    expect(errorCode(new Error("missing"))).toBeUndefined();
    expect(errorCode(null)).toBeUndefined();
    const bare = Object.create(null);
    bare.code = "40P01";
    expect(errorCode(bare)).toBe("40P01");
  });
});

describe("ensureJobNameSingletonKeyIndex", () => {
  it("builds deterministic child index names under the 63-byte PostgreSQL identifier limit", () => {
    const name1 = deterministicPgBossChildIndexName("pgboss", "job_common");
    const name2 = deterministicPgBossChildIndexName("pgboss", "job_common");
    const name3 = deterministicPgBossChildIndexName("pgboss", "j1234567890abcdef");
    expect(name1).toBe(name2);
    expect(name1).not.toBe(name3);
    expect(name1).toMatch(/^pgboss_jnsk_[0-9a-f]{16}$/);
    expect(Buffer.byteLength(name1, "utf8")).toBeLessThanOrEqual(63);
  });

  it("returns on the read-only fast path without acquiring the advisory lock for ordinary and partitioned tables", async () => {
    const ordinary = makeFastPathValidPool("r");
    await ensureJobNameSingletonKeyIndex(ordinary.pool);
    expect(ordinary.connect).not.toHaveBeenCalled();

    const partitioned = makeFastPathValidPool("p");
    await ensureJobNameSingletonKeyIndex(partitioned.pool);
    expect(partitioned.connect).not.toHaveBeenCalled();
  });

  it("retries SQLSTATE 55P03 during ON ONLY parent creation and ATTACH PARTITION with bounded backoff", async () => {
    const delays: number[] = [];
    let onOnlyAttempts = 0;
    let attachAttempts = 0;
    let parentCreated = false;
    let attached = false;

    const childName = deterministicPgBossChildIndexName("pgboss", "job_common");
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes("pg_try_advisory_lock")) {
          expect(params).toEqual([PG_BOSS_INDEX_ADVISORY_LOCK_KEY]);
          return { rows: [{ locked: true }] };
        }
        if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: true }] };
        if (sql.includes("current_setting")) {
          return { rows: [{ statement_timeout: "30s", lock_timeout: "10s" }] };
        }
        if (sql.includes("set_config")) return { rows: [] };
        if (
          !sql.includes("AS rel_oid") &&
          !sql.includes("AS index_oid") &&
          sql.includes("AS table_oid")
        ) {
          return {
            rows: [{ table_oid: "100", schema_name: "pgboss", table_name: "job", relkind: "p" }],
          };
        }
        if (sql.includes("ON ONLY pgboss.job")) {
          onOnlyAttempts += 1;
          if (onOnlyAttempts === 1) {
            throw Object.assign(new Error("canceling statement due to lock timeout"), {
              code: "55P03",
            });
          }
          parentCreated = true;
          return { rows: [] };
        }
        if (sql.includes("ATTACH PARTITION")) {
          attachAttempts += 1;
          if (attachAttempts <= 2) {
            throw Object.assign(new Error("canceling statement due to lock timeout"), {
              code: "55P03",
            });
          }
          attached = true;
          return { rows: [] };
        }
        if (
          !sql.includes("AS rel_oid") &&
          !sql.includes("AS index_oid") &&
          sql.includes("inh.inhparent = $1::oid")
        ) {
          return {
            rows: [{ oid: "101", schema_name: "pgboss", rel_name: "job_common", relkind: "r" }],
          };
        }
        if (sql.includes("AS index_oid")) {
          return {
            rows: attached
              ? [
                  {
                    index_oid: "201",
                    table_oid: "101",
                    is_valid: true,
                    is_ready: true,
                    is_live: true,
                  },
                ]
              : [],
          };
        }
        if (sql.includes("WHERE i.indrelid = $1::oid")) {
          return {
            rows: [
              makeValidJobIndexRow({
                rel_oid: "201",
                rel_name: childName,
                relkind: "i",
                table_oid: "101",
                table_name: "job_common",
                is_attached_partition: attached,
              }),
            ],
          };
        }
        if (sql.includes("AS rel_oid")) {
          if (!parentCreated) return { rows: [] };
          return {
            rows: [
              makeValidJobIndexRow({
                rel_oid: "200",
                relkind: "I",
                is_valid: attached,
                is_ready: true,
                is_live: true,
              }),
            ],
          };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    } as unknown as PoolClient;

    const pool = {
      query: vi.fn(async () => ({ rows: [] })),
      connect: vi.fn(async () => client),
    } as unknown as Pool;

    await ensureJobNameSingletonKeyIndex(pool, {
      metadataLockRetries: 3,
      metadataLockRetryBaseDelayMs: 50,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(onOnlyAttempts).toBe(2);
    expect(attachAttempts).toBe(3);
    expect(delays).toEqual([50, 50, 100]);
  });

  it("fails with db.partition_index_attach_failed when ATTACH PARTITION exhausts 55P03 retries", async () => {
    const delays: number[] = [];
    const childName = deterministicPgBossChildIndexName("pgboss", "job_common");
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
        if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: true }] };
        if (sql.includes("current_setting")) {
          return { rows: [{ statement_timeout: "30s", lock_timeout: "10s" }] };
        }
        if (sql.includes("set_config")) return { rows: [] };
        if (
          !sql.includes("AS rel_oid") &&
          !sql.includes("AS index_oid") &&
          sql.includes("AS table_oid")
        ) {
          return {
            rows: [{ table_oid: "100", schema_name: "pgboss", table_name: "job", relkind: "p" }],
          };
        }
        if (sql.includes("ATTACH PARTITION")) {
          throw Object.assign(new Error("canceling statement due to lock timeout"), {
            code: "55P03",
          });
        }
        if (
          !sql.includes("AS rel_oid") &&
          !sql.includes("AS index_oid") &&
          sql.includes("inh.inhparent = $1::oid")
        ) {
          return {
            rows: [{ oid: "101", schema_name: "pgboss", rel_name: "job_common", relkind: "r" }],
          };
        }
        if (sql.includes("AS index_oid")) return { rows: [] };
        if (sql.includes("WHERE i.indrelid = $1::oid")) {
          return {
            rows: [
              makeValidJobIndexRow({
                rel_oid: "201",
                rel_name: childName,
                relkind: "i",
                table_oid: "101",
                table_name: "job_common",
              }),
            ],
          };
        }
        if (sql.includes("AS rel_oid")) {
          return {
            rows: [
              makeValidJobIndexRow({
                rel_oid: "200",
                relkind: "I",
                is_valid: false,
              }),
            ],
          };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    } as unknown as PoolClient;

    const pool = {
      query: vi.fn(async () => ({ rows: [] })),
      connect: vi.fn(async () => client),
    } as unknown as Pool;

    await expect(
      ensureJobNameSingletonKeyIndex(pool, {
        metadataLockRetries: 2,
        metadataLockRetryBaseDelayMs: 10,
        sleep: async (ms) => {
          delays.push(ms);
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof AppError &&
        err.domain === "db" &&
        err.kind === "partition_index_attach_failed",
    );
    expect(delays).toEqual([10, 20]);
  });

  it("rejects subpartitioned pg-boss layouts with db.unsupported_partition_layout", async () => {
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
        if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: true }] };
        if (
          !sql.includes("AS rel_oid") &&
          !sql.includes("AS index_oid") &&
          sql.includes("AS table_oid")
        ) {
          return {
            rows: [{ table_oid: "100", schema_name: "pgboss", table_name: "job", relkind: "p" }],
          };
        }
        if (
          !sql.includes("AS rel_oid") &&
          !sql.includes("AS index_oid") &&
          sql.includes("inh.inhparent = $1::oid")
        ) {
          return {
            rows: [{ oid: "101", schema_name: "pgboss", rel_name: "job_nested", relkind: "p" }],
          };
        }
        if (sql.includes("AS rel_oid")) {
          return {
            rows: [
              makeValidJobIndexRow({
                rel_oid: "200",
                relkind: "I",
                is_valid: false,
              }),
            ],
          };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    } as unknown as PoolClient;

    const pool = {
      query: vi.fn(async () => ({ rows: [] })),
      connect: vi.fn(async () => client),
    } as unknown as Pool;

    await expect(ensureJobNameSingletonKeyIndex(pool)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof AppError &&
        err.domain === "db" &&
        err.kind === "unsupported_partition_layout",
    );
  });

  it("rejects a mismatched existing parent index with db.index_definition_mismatch", async () => {
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
        if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: true }] };
        if (
          !sql.includes("AS rel_oid") &&
          !sql.includes("AS index_oid") &&
          sql.includes("AS table_oid")
        ) {
          return {
            rows: [{ table_oid: "100", schema_name: "pgboss", table_name: "job", relkind: "p" }],
          };
        }
        if (sql.includes("AS rel_oid")) {
          return {
            rows: [
              makeValidJobIndexRow({
                rel_oid: "200",
                relkind: "I",
                is_unique: true,
              }),
            ],
          };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    } as unknown as PoolClient;

    const pool = {
      query: vi.fn(async () => ({ rows: [] })),
      connect: vi.fn(async () => client),
    } as unknown as Pool;

    await expect(ensureJobNameSingletonKeyIndex(pool)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof AppError && err.domain === "db" && err.kind === "index_definition_mismatch",
    );
  });
});

describe("retireCodeIndexBuildQueue", () => {
  it("deletes the retired code-index queue even when it still has jobs", async () => {
    const deleteQueue = vi.fn(async () => undefined);
    const boss = {
      getQueue: vi.fn(async (name: string) => ({ name })),
      getQueueStats: vi.fn(async () => [{ queuedCount: 3, activeCount: 1, deferredCount: 0 }]),
      deleteQueue,
    } as unknown as PgBoss;

    await retireCodeIndexBuildQueue(boss);

    expect(deleteQueue).toHaveBeenCalledWith("code-index-build");
  });
});

describe("retireLeftoverCiRefreshQueues", () => {
  it("deletes empty retired refresh queues", async () => {
    const deleteQueue = vi.fn(async () => undefined);
    const boss = {
      getQueue: vi.fn(async () => ({ name: "present" })),
      getQueueStats: vi.fn(async () => [{ queuedCount: 0, activeCount: 0, deferredCount: 0 }]),
      deleteQueue,
    } as unknown as PgBoss;

    await retireLeftoverCiRefreshQueues(boss);

    expect(deleteQueue).toHaveBeenCalledWith("agent-work-ci-refresh");
    expect(deleteQueue).toHaveBeenCalledWith("agent-work-ci-refresh-dead");
  });

  it("leaves a retired queue with live jobs in place", async () => {
    const deleteQueue = vi.fn(async () => undefined);
    const boss = {
      getQueue: vi.fn(async (name: string) => (name === "agent-work-ci-refresh" ? { name } : null)),
      getQueueStats: vi.fn(async () => [{ queuedCount: 2, activeCount: 0, deferredCount: 0 }]),
      deleteQueue,
    } as unknown as PgBoss;

    await retireLeftoverCiRefreshQueues(boss);

    expect(deleteQueue).not.toHaveBeenCalled();
    expect(vi.mocked(logWarn)).toHaveBeenCalledWith("retired_queue_not_empty", {
      queue: "agent-work-ci-refresh",
      liveCount: 2,
    });
  });
});

describe("createStartedBoss", () => {
  it("stops the instance and rethrows when start fails", async () => {
    const startError = Object.assign(new Error("connect ENOTFOUND"), { code: "ENOTFOUND" });
    pgBossHarness.start.mockRejectedValueOnce(startError);
    pgBossHarness.stop.mockResolvedValueOnce(undefined);

    await expect(
      createStartedBoss(makeTestConfig({ runtime: { databaseUrl: "postgres://test" } })),
    ).rejects.toBe(startError);
    expect(pgBossHarness.stop).toHaveBeenCalledWith({
      close: true,
      graceful: false,
      timeout: 1_000,
    });
  });

  it("rethrows the start error when stop also fails", async () => {
    const startError = Object.assign(new Error("connect ENOTFOUND"), { code: "ENOTFOUND" });
    pgBossHarness.start.mockRejectedValueOnce(startError);
    pgBossHarness.stop.mockRejectedValueOnce(new Error("stop failed"));

    await expect(
      createStartedBoss(makeTestConfig({ runtime: { databaseUrl: "postgres://test" } })),
    ).rejects.toBe(startError);
  });
});
