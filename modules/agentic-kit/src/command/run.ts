import {
  type AgentRunInput,
  type AgentRunStatus,
  type AgentStreamEvent,
  type AiStreamEvent,
  type AiStreamInput,
  type AiUsage,
  GatewayRelayError,
  type ModuleGatewayClient,
} from "../view/gateway";

export type CommandTransport =
  | { readonly input: AiStreamInput; readonly kind: "inline" }
  | {
      readonly input: Omit<AgentRunInput, "request"> & {
        readonly request?: string;
      };
      readonly kind: "sweeping";
    };

export type CommandRunEvent =
  | {
      readonly execution?: string;
      readonly kind: "started";
      readonly request: string;
      readonly status: AgentRunStatus;
    }
  | {
      readonly kind: "status";
      readonly status: AgentRunStatus;
      readonly steps?: number;
    }
  | { readonly kind: "step"; readonly step: number; readonly toolName?: string }
  | { readonly delta: string; readonly kind: "delta"; readonly text: string }
  | {
      readonly kind: "snapshot";
      readonly status: AgentRunStatus;
      readonly steps?: number;
      readonly text: string;
    }
  | {
      readonly execution?: string;
      readonly finishReason?: string;
      readonly kind: "finish";
      readonly model?: string;
      readonly provider?: string;
      readonly text: string;
      readonly usage?: AiUsage;
    }
  | { readonly code: string; readonly kind: "error"; readonly message: string };

export interface CommandCancelHandle {
  cancel(): Promise<void>;
}

export interface RunAgenticCommandOptions {
  readonly onCancelHandle?: (handle: CommandCancelHandle) => void;
  readonly signal?: AbortSignal;
}

interface StreamAccumulator {
  completed: boolean;
  model?: string;
  provider?: string;
  text: string;
  usage?: AiUsage;
}

const TERMINAL_FAILURE_STATUSES = new Set([
  "cancelled",
  "failed",
  "interrupted",
]);

const CANCELLED_EVENT: CommandRunEvent = {
  code: "cancelled",
  kind: "error",
  message: "Command cancelled",
};

function toErrorEvent(error: unknown, signal?: AbortSignal): CommandRunEvent {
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

function errorText(value: unknown, status: AgentRunStatus): string {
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

function processAgentEvent(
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

function mapInlineEvent(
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

async function* runInlineCommand(
  gateway: ModuleGatewayClient,
  input: AiStreamInput,
  signal?: AbortSignal
): AsyncGenerator<CommandRunEvent> {
  yield { kind: "started", request: crypto.randomUUID(), status: "running" };
  let text = "";
  let finished = false;

  try {
    for await (const frame of gateway.streamAi(input, signal)) {
      if (signal?.aborted) {
        yield CANCELLED_EVENT;
        return;
      }
      if (frame.kind === "gateway-error") {
        yield { code: frame.code, kind: "error", message: frame.message };
        return;
      }
      if (frame.kind === "gateway-complete") {
        break;
      }
      const mapped = mapInlineEvent(frame.event, text);
      ({ finished, text } = mapped);
      yield mapped.emitted;
      if (finished) {
        return;
      }
    }
    if (signal?.aborted) {
      yield CANCELLED_EVENT;
    } else if (!finished) {
      yield { kind: "finish", text };
    }
  } catch (error) {
    yield toErrorEvent(error, signal);
  }
}

async function* streamAgentExecution(
  gateway: ModuleGatewayClient,
  execution: string,
  signal?: AbortSignal
): AsyncGenerator<CommandRunEvent> {
  const acc: StreamAccumulator = { completed: false, text: "" };

  try {
    for await (const frame of gateway.streamAgent(execution, signal)) {
      if (signal?.aborted) {
        yield CANCELLED_EVENT;
        return;
      }
      if (frame.kind === "gateway-error") {
        yield { code: frame.code, kind: "error", message: frame.message };
        return;
      }
      if (frame.kind === "gateway-complete") {
        break;
      }
      const stepResult = processAgentEvent(frame.event, execution, acc);
      yield* stepResult.events;
      if (stepResult.stop) {
        return;
      }
    }
  } catch (error) {
    yield toErrorEvent(error, signal);
    return;
  }

  if (!acc.completed) {
    yield signal?.aborted
      ? CANCELLED_EVENT
      : {
          code: "transport-closed",
          kind: "error",
          message: "Agent stream ended before completion",
        };
  }
}

async function* runSweepingCommand(
  gateway: ModuleGatewayClient,
  input: Omit<AgentRunInput, "request"> & { readonly request?: string },
  options: RunAgenticCommandOptions
): AsyncGenerator<CommandRunEvent> {
  const { signal } = options;
  const request = input.request ?? crypto.randomUUID();
  let execution: string | null = null;

  options.onCancelHandle?.({
    async cancel() {
      await gateway.cancelAgent(execution ? { execution } : { request });
    },
  });

  yield { kind: "started", request, status: "queued" };

  let started: Awaited<ReturnType<ModuleGatewayClient["runAgent"]>>;
  try {
    started = await gateway.runAgent({ ...input, request }, signal);
  } catch (error) {
    yield toErrorEvent(error, signal);
    return;
  }

  ({ execution } = started);
  yield { execution, kind: "started", request, status: started.status };

  if (TERMINAL_FAILURE_STATUSES.has(started.status)) {
    yield {
      code: started.status === "cancelled" ? "cancelled" : "provider-failure",
      kind: "error",
      message: errorText(undefined, started.status),
    };
    return;
  }

  yield* streamAgentExecution(gateway, execution, signal);
}

export function runAgenticCommand(
  gateway: ModuleGatewayClient,
  transport: CommandTransport,
  options: RunAgenticCommandOptions = {}
): AsyncGenerator<CommandRunEvent> {
  return transport.kind === "inline"
    ? runInlineCommand(gateway, transport.input, options.signal)
    : runSweepingCommand(gateway, transport.input, options);
}
