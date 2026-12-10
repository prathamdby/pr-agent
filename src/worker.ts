import type { Config } from "./settings/index.ts";
import { startAgentWorkWorker, type WorkerHandle } from "./agentWork/worker.ts";

export function startAgentWorker(cfg: Config): Promise<WorkerHandle> {
  return startAgentWorkWorker(cfg);
}
