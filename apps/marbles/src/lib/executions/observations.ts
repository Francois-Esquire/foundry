import {
  type HarnessToolEvent,
  type HarnessToolOutcome,
  toolResultStatus,
} from "@foundry/agents/harness";
import type {
  SessionEvent,
  SessionStream,
  StreamHandlers,
  TurnCall,
  TurnEnding,
} from "@foundry/agents/session";
import { isDomainError } from "@foundry/core/errors";
import type { Output } from "ai";

import type {
  ExecutionObservation,
  ExecutionUsage,
  ObservationStatus,
  ToolCallObservation,
} from "~/lib/executions";

export type RecordObservation = (observation: ExecutionObservation) => void;

const SAFE_CODE = /[^A-Za-z0-9_.:-]/g;
const MAX_CODE_LENGTH = 64;

export function errorCode(error: unknown): string {
  if (!(error instanceof Error)) {
    return "error";
  }
  let suffix = "";
  if (isDomainError(error)) {
    suffix = `:${error.code}`;
  } else if ("statusCode" in error && typeof error.statusCode === "number") {
    suffix = `:${String(error.statusCode)}`;
  }
  return (
    `${error.name}${suffix}`.replace(SAFE_CODE, "").slice(0, MAX_CODE_LENGTH) ||
    "error"
  );
}

function isAbort(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof DOMException !== "undefined" &&
      error instanceof DOMException &&
      error.name === "AbortError")
  );
}

type UsageField = Exclude<keyof ExecutionUsage, "source">;

function finiteNumber(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function callFields(call: TurnCall): Record<UsageField, number | undefined> {
  const { usage } = call;
  const inputTokens = finiteNumber(usage.inputTokens);
  const outputTokens = finiteNumber(usage.outputTokens);
  const totalTokens =
    finiteNumber(usage.totalTokens) ??
    (inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : undefined);
  return {
    cachedInputTokens: finiteNumber(usage.inputTokenDetails?.cacheReadTokens),
    cacheWriteTokens: finiteNumber(usage.inputTokenDetails?.cacheWriteTokens),
    inputTokens,
    outputTokens,
    reasoningTokens: finiteNumber(usage.outputTokenDetails?.reasoningTokens),
    totalTokens,
  };
}

export function usageFromCalls(
  calls: readonly TurnCall[]
): ExecutionUsage | undefined {
  if (calls.length === 0) {
    return undefined;
  }
  const sums = new Map<UsageField, { count: number; total: number }>();
  for (const call of calls) {
    for (const [field, value] of Object.entries(callFields(call)) as [
      UsageField,
      number | undefined,
    ][]) {
      if (value !== undefined) {
        const sum = sums.get(field) ?? { count: 0, total: 0 };
        sums.set(field, {
          count: sum.count + 1,
          total: sum.total + value,
        });
      }
    }
  }
  const fields = [...sums].filter(([, sum]) => sum.count === calls.length);
  if (fields.length === 0) {
    return undefined;
  }
  return {
    ...Object.fromEntries(fields.map(([field, sum]) => [field, sum.total])),
    source: "provider",
  };
}

export interface ObservedTurnTarget {
  readonly model: string;
  readonly provider?: string;
  readonly sessionId: string;
  readonly signal?: AbortSignal;
  readonly tools?: boolean;
}

export type ToolStreamHandlers = Pick<
  StreamHandlers,
  "onHarnessTool" | "onToolCall" | "onToolResult"
>;

export function observeTurn<OUTPUT extends Output.Output = never>(
  record: RecordObservation,
  turn: ObservedTurnTarget,
  open: (handlers: ToolStreamHandlers) => SessionStream<OUTPUT>
): SessionStream<OUTPUT> {
  const base = {
    id: crypto.randomUUID(),
    kind: "model-turn" as const,
    model: turn.model,
    ...(turn.provider === undefined ? {} : { provider: turn.provider }),
    sessionId: turn.sessionId,
    startedAt: new Date().toISOString(),
  };
  record({ ...base, status: "running" });
  let settled = false;
  const settle = (
    status: ObservationStatus,
    code?: string,
    usage?: ExecutionUsage
  ) => {
    if (settled) {
      return;
    }
    settled = true;
    record({
      ...base,
      endedAt: new Date().toISOString(),
      ...(code === undefined ? {} : { errorCode: code }),
      status,
      ...(usage === undefined ? {} : { usage }),
    });
  };
  const tools = turn.tools ? toolObserver(record, turn.sessionId) : undefined;
  const handlers: ToolStreamHandlers = tools
    ? {
        onHarnessTool: (event) => tools.event({ event, type: "harness-tool" }),
        onToolCall: (event) => tools.event({ ...event, type: "tool-call" }),
        onToolResult: (event) => tools.event({ ...event, type: "tool-result" }),
      }
    : {};
  let stream: SessionStream<OUTPUT>;
  try {
    stream = open(handlers);
  } catch (error) {
    tools?.end();
    const cancelled = turn.signal?.aborted === true || isAbort(error);
    settle(cancelled ? "cancelled" : "failed", errorCode(error));
    throw error;
  }
  const settleEnding = (ending: TurnEnding) => {
    tools?.end();
    settle(
      ending.status,
      ending.error === undefined ? undefined : errorCode(ending.error),
      usageFromCalls(ending.calls)
    );
  };
  stream.ending.then(settleEnding, (error) => {
    tools?.end();
    const cancelled = turn.signal?.aborted === true || isAbort(error);
    settle(cancelled ? "cancelled" : "failed", errorCode(error));
  });
  return stream;
}

const CLI_TOOL_STATUS = {
  denied: "denied",
  failed: "failed",
  ran: "complete",
  refused: "denied",
  started: "running",
} as const satisfies Record<HarnessToolOutcome, ObservationStatus>;

export function toolObserver(
  record: RecordObservation,
  sessionId: string
): {
  readonly end: () => void;
  readonly event: (event: SessionEvent) => void;
} {
  const open = new Map<string, ToolCallObservation>();
  const put = (observation: ToolCallObservation) => {
    if (observation.status === "running") {
      open.set(observation.id, observation);
    } else {
      open.delete(observation.id);
    }
    record(observation);
  };
  const finish = (id: string, status: ObservationStatus, code?: string) => {
    const started = open.get(id);
    if (started) {
      put({
        ...started,
        endedAt: new Date().toISOString(),
        ...(code === undefined ? {} : { errorCode: code }),
        status,
      });
    }
  };
  const call = (id: string, name: string) =>
    put({
      id,
      kind: "tool-call",
      name,
      sessionId,
      startedAt: new Date().toISOString(),
      status: "running",
    });
  const cliTool = ({ outcome, toolCallId, toolName }: HarnessToolEvent) => {
    const id = `${sessionId}:${toolCallId}`;
    if (outcome === "started" || !open.has(id)) {
      call(id, toolName);
    }
    if (outcome !== "started") {
      finish(
        id,
        CLI_TOOL_STATUS[outcome],
        outcome === "ran" ? undefined : outcome
      );
    }
  };
  return {
    end() {
      for (const id of [...open.keys()]) {
        finish(id, "cancelled");
      }
    },
    event(event) {
      if (event.type === "tool-call") {
        call(`${sessionId}:${event.toolCallId}`, event.name);
      } else if (event.type === "tool-result" && !event.preliminary) {
        const id = `${sessionId}:${event.toolCallId}`;
        const status = toolResultStatus(event);
        if (status === "denied") {
          finish(id, "denied", "denied");
        } else if (status === "failed") {
          finish(id, "failed", "tool_error");
        } else {
          finish(id, "complete");
        }
      } else if (event.type === "harness-tool") {
        cliTool(event.event);
      }
    },
  };
}
