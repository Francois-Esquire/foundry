import type { SessionChangeEvent } from "@foundry/agents/session";
import type { ArtifactEvent } from "@foundry/artifacts";
import {
  type DomainEvent,
  defineSource,
  type Source,
} from "@foundry/events/host";
import type { SandboxEvent } from "@foundry/sandbox/store";
import type { TaskEvent } from "@foundry/tasks";
import type { WorkspaceEvent } from "@foundry/workspaces/schema";
import type { RunEvent } from "~/lib/runs/records";

export type WorktreeEvent =
  | {
      readonly at: string;
      readonly branch: string | null;
      readonly id: string;
      readonly owned: true;
      readonly repository: string;
      readonly root: string;
      readonly runId?: string;
      readonly type: "worktree.created";
    }
  | {
      readonly at: string;
      readonly branch: string | null;
      readonly id: string;
      readonly owned: false;
      readonly repository: string;
      readonly root: string;
      readonly runId?: string;
      readonly type: "worktree.connected";
    }
  | {
      readonly at: string;
      readonly branch: string | null;
      readonly id: string;
      readonly owned: boolean;
      readonly repository: string;
      readonly root: string;
      readonly runId?: string;
      readonly type: "worktree.removed";
    };

export type WorktreeEventInput =
  | Omit<
      Extract<WorktreeEvent, { readonly type: "worktree.created" }>,
      "at" | "id"
    >
  | Omit<
      Extract<WorktreeEvent, { readonly type: "worktree.connected" }>,
      "at" | "id"
    >
  | Omit<
      Extract<WorktreeEvent, { readonly type: "worktree.removed" }>,
      "at" | "id"
    >;

export function worktreeEvent(input: WorktreeEventInput): WorktreeEvent {
  return {
    at: new Date().toISOString(),
    id: crypto.randomUUID(),
    ...input,
  };
}

export {
  assertEventScope,
  type DeliveredEvent,
  type DomainEvent,
  type EventRecord as MarblesEvent,
  type EventRecordData as MarblesEventData,
  type Handler,
  type Observable,
  observable,
  type RawEvent,
  SOURCE,
  type Source,
  sourceKey,
  toEventRecord as toMarblesEvent,
} from "@foundry/events/host";
export const TASKS: Source<DomainEvent<TaskEvent>> = defineSource("tasks");
export const RUNS: Source<DomainEvent<RunEvent>> = defineSource("runs");
export const ARTIFACTS: Source<DomainEvent<ArtifactEvent>> =
  defineSource("artifacts");
export const SANDBOXES: Source<DomainEvent<SandboxEvent>> =
  defineSource("sandboxes");
export const SESSIONS: Source<DomainEvent<SessionChangeEvent>> =
  defineSource("sessions");
export const WORKSPACES: Source<DomainEvent<WorkspaceEvent>> =
  defineSource("workspaces");
export const WORKTREES: Source<DomainEvent<WorktreeEvent>> =
  defineSource("worktrees");
