import { onTestFinished } from "vitest";
import type { WorksExecution } from "~/main/execution/contract";
import {
  startWorksEngine,
  type WorksEngineOptions,
} from "~/main/execution/engine";

export async function startTestExecution(
  options: WorksEngineOptions = {}
): Promise<WorksExecution> {
  const execution = await startWorksEngine(options);
  onTestFinished(() => execution.close());
  return execution;
}
