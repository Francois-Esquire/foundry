import type { SessionChangeEvent } from "@foundry/agents/session";
import type { ArtifactEvent } from "@foundry/artifacts";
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

declare const payloadType: unique symbol;

export type MarblesEventData = Readonly<Record<string, unknown>>;

export interface MarblesEvent<
  TData extends MarblesEventData = MarblesEventData,
  TType extends string = string,
> {
  readonly data: TData;
  readonly id: string;
  readonly scope: string;
  readonly timestamp: string;
  readonly type: TType;
}

export interface RawEvent {
  readonly at: string;
  readonly id: string;
  readonly type: string;
}

export type DomainEvent<TEvent extends RawEvent> = TEvent extends {
  readonly type: infer TType extends string;
}
  ? MarblesEvent<Omit<TEvent, "at" | "id" | "type">, TType>
  : never;

export function assertEventScope(scope: string): void {
  if (scope.length === 0 || !scope.isWellFormed() || scope.includes("\u0000")) {
    throw new RangeError(
      "scope must be a nonempty string with no U+0000 and no lone surrogate"
    );
  }
}

export function toMarblesEvent<TEvent extends RawEvent>(
  raw: TEvent,
  scope: string
): DomainEvent<TEvent> {
  assertEventScope(scope);
  const { at, id, type, ...data } = raw;
  return {
    data,
    id,
    scope,
    timestamp: at,
    type,
  } as DomainEvent<TEvent>;
}

export type DeliveredEvent<T extends MarblesEvent = MarblesEvent> = T & {
  propagate(): Promise<void>;
  readonly signal: AbortSignal;
};

export type Source<T extends MarblesEvent = MarblesEvent> = symbol & {
  readonly [payloadType]?: T;
};

export type Handler<T> = (
  event: T extends MarblesEvent ? DeliveredEvent<T> : T
) => void | Promise<void>;

export const SOURCE: unique symbol = Symbol.for("marbles.source") as never;

export interface Observable<T extends MarblesEvent> {
  readonly [SOURCE]: Source<T>;
}

const SOURCE_PREFIX = "marbles.source.";
const keys = new Map<symbol, string>();

function defineSource<T extends MarblesEvent>(key: string): Source<T> {
  const source = Symbol.for(`${SOURCE_PREFIX}${key}`);
  keys.set(source, key);
  return source as Source<T>;
}

export function sourceKey(source: symbol): string | undefined {
  const known = keys.get(source);
  if (known !== undefined) {
    return known;
  }
  const shared = Symbol.keyFor(source);
  if (shared?.startsWith(SOURCE_PREFIX)) {
    return shared.slice(SOURCE_PREFIX.length);
  }
  return undefined;
}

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

export function observable<O extends object, T extends MarblesEvent>(
  target: O,
  source: Source<T>
): O & Observable<T> {
  Object.defineProperty(target, SOURCE, { value: source });
  return target as O & Observable<T>;
}
