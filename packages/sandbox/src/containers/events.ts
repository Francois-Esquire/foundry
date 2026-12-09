import type { ContainerRow, SandboxEvent } from "../store/schema";

const ENTERED: Partial<Record<ContainerRow["status"], SandboxEvent["type"]>> = {
  failed: "sandbox.failed",
  paused: "sandbox.paused",
  running: "sandbox.started",
  stopped: "sandbox.stopped",
};

export function enteredEvent(
  current: ContainerRow,
  next: ContainerRow
): SandboxEvent["type"] | undefined {
  if (next.status === current.status) {
    return;
  }
  if (current.status === "paused" && next.status === "running") {
    return "sandbox.resumed";
  }
  return ENTERED[next.status];
}

export function sandboxEvent(
  type: SandboxEvent["type"],
  id: string,
  containerId: string,
  at: number
): SandboxEvent {
  return { at: new Date(at).toISOString(), containerId, id, type };
}
