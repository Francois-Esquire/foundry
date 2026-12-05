import {
  type AgentRunStatus,
  type AgentStreamEvent,
  type AiStreamEvent,
  type AiUsage,
  GatewayRelayError,
} from "../view/gateway";
import type { CommandRunEvent } from "./run";

export interface StreamAccumulator {
  completed: boolean;
  model?: string;
  provider?: string;
  text: string;
  usage?: AiUsage;
}

export const TERMINAL_FAILURE_STATUSES = new Set<AgentRunStatus>([
  "cancelled",
  "failed",
  "interrupted",
]);

export const CANCELLED_EVENT: CommandRunEvent = {
  code: "cancelled",
  kind: "error",
  message: "Command cancelled",
};

export function toErrorEvent(
  error: unknown,
  signal?: AbortSignal
): CommandRunEvent {
  if (signal?.aborted) {
    return CANCELLED_EVENT;
  }
  if (error instanceof GatewayRelayError) {
    return { code: error.code, kind: "error", message: error.message };
  }
  if (error instanceof Error) {
    return error.name === "AbortError"
      ? CANCELLED_EVENT
      : { code: "provider-failure", kind: "error", message: error.message };
  }
  return { code: "provider-failure", kind: "error", message: "Command failed" };
}

export function errorText(value: unknown, status: AgentRunStatus): string {
  if (typeof value === "string" && value.trim().length > 0) {
    return value;
  }
  if (
    typeof value === "object" &&
    value !== null &&
    "message" in value &&
    typeof value.message === "string"
  ) {
    return value.message;
  }
  return status === "cancelled"
    ? "Command cancelled"
    : `Agent execution ${status}`;
}

function terminalStatusEvent(
  status: AgentRunStatus,
  execution: string,
  acc: StreamAccumulator,
  error?: unknown
): CommandRunEvent | null {
  if (status === "complete") {
    return {
      execution,
      kind: "finish",
      model: acc.model,
      provider: acc.provider,
      text: acc.text,
      usage: acc.usage,
    };
  }
  if (TERMINAL_FAILURE_STATUSES.has(status)) {
    return {
      code: status === "cancelled" ? "cancelled" : "provider-failure",
      kind: "error",
      message: errorText(error, status),
    };
  }
  return null;
}

export function processAgentEvent(
  event: AgentStreamEvent,
  execution: string,
  acc: StreamAccumulator
): { readonly events: CommandRunEvent[]; readonly stop: boolean } {
  acc.model = event.model ?? acc.model;
  acc.provider = event.provider ?? acc.provider;
  acc.usage = event.usage ?? acc.usage;

  if (event.kind === "delta") {
    const delta = event.delta ?? "";
    acc.text = event.text === undefined ? acc.text + delta : event.text;
    return { events: [{ delta, kind: "delta", text: acc.text }], stop: false };
  }
  if (event.kind === "step") {
    return {
      events:
        event.step === undefined
          ? []
          : [{ kind: "step", step: event.step, toolName: event.toolName }],
      stop: false,
    };
  }

  if (event.text !== undefined) {
    ({ text: acc.text } = event);
  }
  const status = event.status ?? "running";
  const emitted: CommandRunEvent[] =
    event.kind === "snapshot"
      ? [{ kind: "snapshot", status, steps: event.steps, text: acc.text }]
      : [{ kind: "status", status, steps: event.steps }];
  const terminal = terminalStatusEvent(status, execution, acc, event.error);
  if (terminal) {
    acc.completed = terminal.kind === "finish";
    emitted.push(terminal);
    return { events: emitted, stop: true };
  }
  return { events: emitted, stop: false };
}

export function mapInlineEvent(
  event: AiStreamEvent,
  currentText: string
): {
  readonly emitted: CommandRunEvent;
  readonly finished: boolean;
  readonly text: string;
} {
  if (event.type === "delta") {
    const text = currentText + event.text;
    return {
      emitted: { delta: event.text, kind: "delta", text },
      finished: false,
      text,
    };
  }
  const text = event.text.length > 0 ? event.text : currentText;
  return {
    emitted: {
      finishReason: event.finishReason,
      kind: "finish",
      model: event.model,
      provider: event.provider,
      text,
      usage: event.usage,
    },
    finished: true,
    text,
  };
}
