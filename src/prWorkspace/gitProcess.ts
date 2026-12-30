import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import {
  LOCAL_WORKSPACE_GIT_GROUP_POLL_MS,
  LOCAL_WORKSPACE_GIT_KILL_CONFIRM_MS,
  LOCAL_WORKSPACE_GIT_KILL_GRACE_MS,
  LOCAL_WORKSPACE_OBJECT_STORE_CAP_POLL_MS,
} from "../settings/index.ts";
import { objectStoreAllocatedBytes } from "./workspaceResource.ts";

export type GitGroupCleanup = "not_needed" | "complete" | "still_alive" | "failed";

export type GitObjectStoreByteLimit = {
  readonly objectsDir: string;
  readonly maxBytes: number;
};

export type GitProcessResult = {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly stderrLimited: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly aborted?: boolean;
  readonly outputLimited: boolean;
  readonly byteLimitExceeded: boolean;
  readonly objectStoreBytes: number | null;
  readonly objectStoreMonitorErrorCode: string | null;
  readonly killed: boolean;
  readonly spawnErrorCode: string | null;
  readonly cleanup: GitGroupCleanup;
  readonly cleanupErrorCode: string | null;
  readonly elapsedMs: number;
};

export type GitProcessOptions = {
  readonly executable?: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxBufferBytes: number;
  readonly stdin?: Buffer | string;
  readonly signal?: AbortSignal;
  readonly objectStoreByteLimit?: GitObjectStoreByteLimit;
};

function errorCodeOf(error: unknown): string {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : "UNKNOWN";
}

function signalGroup(
  pgid: number,
  signal: NodeJS.Signals | 0,
): "delivered" | "gone" | { readonly errorCode: string } {
  try {
    process.kill(-pgid, signal);
    return "delivered";
  } catch (error) {
    const code = errorCodeOf(error);
    return code === "ESRCH" ? "gone" : { errorCode: code };
  }
}

export function runGitProcess(
  args: readonly string[],
  options: GitProcessOptions,
): Promise<GitProcessResult> {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stderrLimited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let exited = false;
    let closed = false;
    let timedOut = false;
    let aborted = false;
    let outputLimited = false;
    let byteLimitExceeded = false;
    let objectStoreBytes: number | null = null;
    let objectStoreMonitorErrorCode: string | null = null;
    let killed = false;
    let spawnErrorCode: string | null = null;
    let termination: "idle" | "running" | GitGroupCleanup = "idle";
    let cleanupErrorCode: string | null = null;
    let settled = false;
    const timers = new Set<ReturnType<typeof setTimeout>>();

    const child = spawn(options.executable ?? "git", [...args], {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: [options.stdin == null ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const pgid = child.pid;

    const schedule = (ms: number, run: () => void) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        run();
      }, ms);
      timers.add(timer);
    };

    const clearTimers = () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    };

    let removeAbortListener: (() => void) | null = null;

    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimers();
      removeAbortListener?.();
      removeAbortListener = null;
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      void (async () => {
        const limit = options.objectStoreByteLimit;
        if (limit && !byteLimitExceeded && objectStoreMonitorErrorCode == null) {
          try {
            const bytes = await objectStoreAllocatedBytes(limit.objectsDir);
            objectStoreBytes = Math.max(objectStoreBytes ?? 0, bytes);
            if (bytes > limit.maxBytes) byteLimitExceeded = true;
          } catch (error) {
            objectStoreMonitorErrorCode = errorCodeOf(error);
          }
        }
        resolve({
          stdout: Buffer.concat(stdoutChunks),
          stderr: Buffer.concat(stderrChunks),
          stderrLimited,
          exitCode,
          signal: exitSignal,
          timedOut,
          aborted,
          outputLimited,
          byteLimitExceeded,
          objectStoreBytes,
          objectStoreMonitorErrorCode,
          killed,
          spawnErrorCode,
          cleanup: termination === "idle" || termination === "running" ? "not_needed" : termination,
          cleanupErrorCode,
          elapsedMs: Math.round(performance.now() - startedAt),
        });
      })();
    };

    const maybeSettle = () => {
      if (settled || termination === "running") return;
      if (spawnErrorCode != null && pgid == null) {
        settle();
        return;
      }
      if (
        termination === "failed" ||
        termination === "still_alive" ||
        (termination === "complete" && exited) ||
        (exited && closed)
      ) {
        settle();
      }
    };

    const finishTermination = (outcome: GitGroupCleanup, errorCode: string | null = null) => {
      if (termination !== "running") return;
      termination = outcome;
      cleanupErrorCode = errorCode;
      clearTimers();
      if (outcome === "complete" && !exited) {
        schedule(LOCAL_WORKSPACE_GIT_KILL_CONFIRM_MS, () => {
          exited = true;
          maybeSettle();
        });
      }
      maybeSettle();
    };

    const signalRunningGroup = (groupId: number, signal: 0 | "SIGKILL" | "SIGTERM") => {
      const outcome = signalGroup(groupId, signal);
      if (outcome === "delivered") return true;
      finishTermination(
        outcome === "gone" ? "complete" : "failed",
        outcome === "gone" ? null : outcome.errorCode,
      );
      return false;
    };

    const pollGroupExit = (deadline: number, stage: "grace" | "confirm") => {
      if (pgid == null || termination !== "running" || !signalRunningGroup(pgid, 0)) return;
      if (performance.now() < deadline) {
        schedule(LOCAL_WORKSPACE_GIT_GROUP_POLL_MS, () => {
          pollGroupExit(deadline, stage);
        });
        return;
      }
      if (stage === "confirm") {
        finishTermination("still_alive", "ETIMEDOUT");
        return;
      }
      if (signalRunningGroup(pgid, "SIGKILL")) {
        pollGroupExit(performance.now() + LOCAL_WORKSPACE_GIT_KILL_CONFIRM_MS, "confirm");
      }
    };

    const terminate = () => {
      if (pgid == null || termination !== "idle" || settled) return;
      termination = "running";
      clearTimers();
      if (!signalRunningGroup(pgid, "SIGTERM")) return;
      killed =
        timedOut ||
        aborted ||
        outputLimited ||
        byteLimitExceeded ||
        objectStoreMonitorErrorCode != null;
      schedule(LOCAL_WORKSPACE_GIT_GROUP_POLL_MS, () => {
        pollGroupExit(performance.now() + LOCAL_WORKSPACE_GIT_KILL_GRACE_MS, "grace");
      });
    };

    const collect = (chunks: Buffer[], stream: "stdout" | "stderr") => (chunk: Buffer) => {
      if (settled || outputLimited) return;
      const room = options.maxBufferBytes - (stream === "stdout" ? stdoutBytes : stderrBytes);
      const kept = chunk.length > room ? chunk.subarray(0, Math.max(room, 0)) : chunk;
      if (kept.length > 0) chunks.push(kept);
      if (stream === "stdout") stdoutBytes += kept.length;
      else stderrBytes += kept.length;
      if (chunk.length > room) {
        outputLimited = true;
        if (stream === "stderr") stderrLimited = true;
        terminate();
      }
    };

    child.stdout?.on("data", collect(stdoutChunks, "stdout"));
    child.stderr?.on("data", collect(stderrChunks, "stderr"));
    child.stdout?.on("error", () => undefined);
    child.stderr?.on("error", () => undefined);
    if (options.stdin != null && child.stdin != null) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.stdin);
    }

    child.on("error", (error) => {
      if (spawnErrorCode == null && !exited) spawnErrorCode = errorCodeOf(error);
      if (pgid == null) closed = true;
      maybeSettle();
    });
    child.on("exit", (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      if (
        pgid != null &&
        termination === "idle" &&
        !settled &&
        closed &&
        signalGroup(pgid, 0) === "delivered"
      ) {
        terminate();
      }
      maybeSettle();
    });
    child.on("close", () => {
      closed = true;
      if (
        pgid != null &&
        termination === "idle" &&
        !settled &&
        exited &&
        signalGroup(pgid, 0) === "delivered"
      ) {
        terminate();
        return;
      }
      maybeSettle();
    });

    if (pgid != null) {
      schedule(Math.max(options.timeoutMs, 1), () => {
        if (settled || termination !== "idle") return;
        timedOut = true;
        terminate();
      });
      const abortSignal = options.signal;
      if (abortSignal != null) {
        const onAbort = () => {
          if (settled || termination !== "idle") return;
          aborted = true;
          terminate();
        };
        if (abortSignal.aborted) {
          onAbort();
        } else {
          abortSignal.addEventListener("abort", onAbort, { once: true });
          removeAbortListener = () => {
            abortSignal.removeEventListener("abort", onAbort);
          };
        }
      }
    }

    const isMonitorActive = () => !settled && termination === "idle";
    const pollByteLimit = async () => {
      const limit = options.objectStoreByteLimit;
      if (!limit || !isMonitorActive()) return;
      try {
        const bytes = await objectStoreAllocatedBytes(limit.objectsDir);
        objectStoreBytes = Math.max(objectStoreBytes ?? 0, bytes);
        if (bytes > limit.maxBytes && isMonitorActive()) {
          byteLimitExceeded = true;
          terminate();
        }
      } catch (error) {
        objectStoreMonitorErrorCode = errorCodeOf(error);
        if (isMonitorActive()) terminate();
      } finally {
        if (isMonitorActive()) {
          schedule(LOCAL_WORKSPACE_OBJECT_STORE_CAP_POLL_MS, () => {
            void pollByteLimit();
          });
        }
      }
    };

    if (options.objectStoreByteLimit) {
      schedule(LOCAL_WORKSPACE_OBJECT_STORE_CAP_POLL_MS, () => {
        void pollByteLimit();
      });
    }
  });
}
