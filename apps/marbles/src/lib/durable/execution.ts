import type { StepContext } from "@foundry/workflows/step";
import { sharedContextRuntime } from "~/lib/async-context/runtime";
import type { ManagerArgs } from "~/lib/definitions/bindings";

interface DurableExecution extends ManagerArgs {
  readonly ctx: StepContext;
}
const execution = sharedContextRuntime().variable<DurableExecution>(
  Symbol.for("marbles.durable.execution.v1")
);

export function withinDurableExecution<T>(
  args: DurableExecution,
  work: () => T
): T {
  return execution.run(args, work);
}
export function executionArgs(fallback: ManagerArgs): ManagerArgs {
  return execution.get() ?? fallback;
}
export function executionContext(
  fallback: Pick<DurableExecution, "ctx" | "frame" | "scope">
): Pick<DurableExecution, "ctx" | "frame" | "scope"> {
  return execution.get() ?? fallback;
}
