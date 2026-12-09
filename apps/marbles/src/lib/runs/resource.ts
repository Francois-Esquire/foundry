import type { SessionRef } from "~/lib/definitions/types";
import type { ExecutionStatus } from "~/lib/executions/statuses";
import { SETTLED_EXECUTION_STATUSES } from "~/lib/executions/statuses";

export const AGENT_DISPATCH = "agent-dispatch";

interface RunIdentity {
  readonly kind: "agent" | "workflow";
  readonly name: string;
  readonly session?: SessionRef;
}

function field(value: unknown, key: string): unknown {
  return value !== null &&
    typeof value === "object" &&
    Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;
}

function named(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function sessionRef(value: unknown): SessionRef | undefined {
  return named(field(value, "id")) === undefined
    ? undefined
    : (value as SessionRef);
}

function correlationSession(raw: string | undefined): SessionRef | undefined {
  if (raw === undefined) {
    return undefined;
  }
  try {
    return sessionRef(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

export function runIdentity(
  name: string,
  input: unknown,
  correlation?: Readonly<Record<string, string>>
): RunIdentity {
  if (name !== AGENT_DISPATCH) {
    return { kind: "workflow", name };
  }
  const session =
    sessionRef(field(input, "session")) ??
    correlationSession(correlation?.agentSession);
  return {
    kind: "agent",
    name:
      named(field(input, "agentId")) ??
      named(field(input, "agent")) ??
      named(correlation?.agentId) ??
      name,
    ...(session === undefined ? {} : { session }),
  };
}

export function completedRunOutput(
  kind: RunIdentity["kind"],
  value: unknown
): { readonly output: unknown; readonly text?: string } {
  if (kind === "workflow") {
    return { output: value };
  }
  const text = field(value, "text");
  return {
    output: field(value, "output"),
    ...(typeof text === "string" ? { text } : {}),
  };
}

export function resourceRunStatus(status: ExecutionStatus) {
  if (status === "complete") {
    return "completed";
  }
  return status === "interrupted" ? "failed" : status;
}

interface RunStateSnapshot {
  readonly endedAt?: string | undefined;
  readonly error?: string | undefined;
  readonly id: string;
  readonly queuedAt: string;
  readonly startedAt?: string | undefined;
  readonly status: ExecutionStatus;
}

export function summarizeRun(view: RunStateSnapshot, identity: RunIdentity) {
  const terminal = SETTLED_EXECUTION_STATUSES.has(view.status);
  const { kind, name, session } = identity;
  return {
    ...(terminal && view.endedAt !== undefined
      ? { endedAt: view.endedAt }
      : {}),
    ...(terminal && view.error !== undefined ? { error: view.error } : {}),
    id: view.id,
    kind,
    name,
    queuedAt: view.queuedAt,
    ...(session === undefined ? {} : { session }),
    ...(view.startedAt === undefined ? {} : { startedAt: view.startedAt }),
    status: resourceRunStatus(view.status),
  } as const;
}

export interface RunFilter {
  readonly kind?: RunIdentity["kind"];
  readonly name?: string;
  readonly status?: readonly ReturnType<typeof resourceRunStatus>[];
}

export function matchesRun(
  run: Pick<ReturnType<typeof summarizeRun>, "kind" | "name" | "status">,
  query: RunFilter
): boolean {
  return (
    (query.kind === undefined || run.kind === query.kind) &&
    (query.name === undefined || run.name === query.name) &&
    (query.status === undefined || query.status.includes(run.status))
  );
}
