import type {
  AgentRunInput,
  AgentRunStatus,
  AiStreamInput,
  AiUsage,
  ModuleGatewayClient,
} from "../view/gateway";
import {
  CANCELLED_EVENT,
  errorText,
  mapInlineEvent,
  processAgentEvent,
  type StreamAccumulator,
  TERMINAL_FAILURE_STATUSES,
  toErrorEvent,
} from "./run-events";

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
  readonly request?: string;
  readonly signal?: AbortSignal;
}

async function* runInlineCommand(
  gateway: ModuleGatewayClient,
  input: AiStreamInput,
  options: RunAgenticCommandOptions
): AsyncGenerator<CommandRunEvent> {
  const { signal } = options;
  yield {
    kind: "started",
    request: options.request ?? crypto.randomUUID(),
    status: "running",
  };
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
      yield {
        code: "transport-closed",
        kind: "error",
        message: "Inline edit stream ended before completion",
      };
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
  const request = input.request ?? options.request ?? crypto.randomUUID();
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
    ? runInlineCommand(gateway, transport.input, options)
    : runSweepingCommand(gateway, transport.input, options);
}
