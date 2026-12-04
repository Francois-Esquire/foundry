import type { RelayAnswer, RelayEvent } from "../program/relay";
import { serverSentEvents } from "./events";

export class GatewayRelayError extends Error {
  readonly code: string;

  constructor(code: string, message?: string, options?: ErrorOptions) {
    super(message || code, options);
    this.name = "GatewayRelayError";
    this.code = code;
  }
}

export interface AiUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface AiStreamInput {
  readonly maxOutputTokens?: number;
  readonly model?: string;
  readonly prompt: string;
  readonly system?: string;
}

export type AiStreamEvent =
  | { readonly text: string; readonly type: "delta" }
  | {
      readonly finishReason?: string;
      readonly model?: string;
      readonly provider?: string;
      readonly text: string;
      readonly type: "finish";
      readonly usage?: AiUsage;
    };

export type AgentRunStatus =
  | "cancelled"
  | "complete"
  | "failed"
  | "interrupted"
  | "queued"
  | "running"
  | (string & {});

export interface AgentRunInput {
  readonly maxSteps?: number;
  readonly model?: string;
  readonly prompt: string;
  readonly request: string;
  readonly system?: string;
}

export interface AgentRunResult {
  readonly execution: string;
  readonly retried: boolean;
  readonly status: AgentRunStatus;
}

export interface AgentStreamEvent {
  readonly delta?: string;
  readonly error?: unknown;
  readonly execution: string;
  readonly kind: "delta" | "snapshot" | "status" | "step";
  readonly model?: string;
  readonly provider?: string;
  readonly status?: AgentRunStatus;
  readonly step?: number;
  readonly steps?: number;
  readonly text?: string;
  readonly toolName?: string;
  readonly usage?: AiUsage;
}

export type AgentCancelInput =
  | { readonly execution: string }
  | { readonly request: string };

export interface AgentCancelResult {
  readonly status: AgentRunStatus;
}

export type ThemeAppearance = "dark" | "light";
export type ThemeMode = "auto" | "dark" | "light";

export interface ThemeSnapshot {
  readonly effective: ThemeAppearance;
  readonly mode: ThemeMode;
  readonly revision: number;
}

export interface ModuleGatewayClient {
  callArtifact<T = unknown>(
    alias: string,
    input: unknown,
    signal?: AbortSignal
  ): Promise<T>;
  cancelAgent(
    input: AgentCancelInput,
    signal?: AbortSignal
  ): Promise<AgentCancelResult>;
  runAgent(input: AgentRunInput, signal?: AbortSignal): Promise<AgentRunResult>;
  streamAgent(
    execution: string,
    signal?: AbortSignal
  ): AsyncIterable<RelayEvent<AgentStreamEvent>>;
  streamAi(
    input: AiStreamInput,
    signal?: AbortSignal
  ): AsyncIterable<RelayEvent<AiStreamEvent>>;
  watchArtifact<T = unknown>(
    query: URLSearchParams,
    signal?: AbortSignal
  ): AsyncIterable<RelayEvent<T>>;
  watchTheme(signal?: AbortSignal): AsyncIterable<RelayEvent<ThemeSnapshot>>;
}

export type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

export interface ModuleGatewayClientOptions {
  readonly baseUrl?: string;
  readonly fetch?: FetchLike;
}

async function postJson<T>(
  fetchImpl: FetchLike,
  url: string,
  body: unknown,
  signal?: AbortSignal
): Promise<T> {
  const response = await fetchImpl(url, {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
    method: "POST",
    signal,
  });
  if (!response.ok) {
    throw new GatewayRelayError(
      `http-${String(response.status)}`,
      `Relay request failed (${String(response.status)})`
    );
  }
  const answer = (await response.json()) as RelayAnswer<T>;
  if (!answer.ok) {
    throw new GatewayRelayError(answer.code, answer.message);
  }
  return answer.output;
}

async function* openSse<T>(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  signal?: AbortSignal
): AsyncGenerator<RelayEvent<T>> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      ...init,
      headers: {
        accept: "text/event-stream",
        ...init.headers,
      },
      signal,
    });
  } catch (error) {
    if (signal?.aborted) {
      return;
    }
    throw error;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const code =
      response.status === 401 || response.status === 403
        ? "unauthorized"
        : `http-${String(response.status)}`;
    yield {
      code,
      kind: "gateway-error",
      message: `Relay stream failed (${String(response.status)})`,
    };
    return;
  }
  yield* serverSentEvents<T>(response, signal);
}

const TRAILING_SLASHES = /\/+$/;

export function createModuleGatewayClient(
  options: ModuleGatewayClientOptions = {}
): ModuleGatewayClient {
  const base = options.baseUrl?.replace(TRAILING_SLASHES, "") ?? "";
  const getFetch = (): FetchLike => options.fetch ?? globalThis.fetch;

  return {
    callArtifact<T = unknown>(
      alias: string,
      input: unknown,
      signal?: AbortSignal
    ): Promise<T> {
      return postJson<T>(
        getFetch(),
        `${base}/_module/artifacts`,
        { alias, input },
        signal
      );
    },

    cancelAgent(
      input: AgentCancelInput,
      signal?: AbortSignal
    ): Promise<AgentCancelResult> {
      return postJson<AgentCancelResult>(
        getFetch(),
        `${base}/_module/agents/cancel`,
        input,
        signal
      );
    },

    runAgent(
      input: AgentRunInput,
      signal?: AbortSignal
    ): Promise<AgentRunResult> {
      return postJson<AgentRunResult>(
        getFetch(),
        `${base}/_module/agents/run`,
        input,
        signal
      );
    },

    streamAgent(
      execution: string,
      signal?: AbortSignal
    ): AsyncIterable<RelayEvent<AgentStreamEvent>> {
      const query = new URLSearchParams({ execution });
      return openSse<AgentStreamEvent>(
        getFetch(),
        `${base}/_module/agents/stream?${query}`,
        { method: "GET" },
        signal
      );
    },

    streamAi(
      input: AiStreamInput,
      signal?: AbortSignal
    ): AsyncIterable<RelayEvent<AiStreamEvent>> {
      return openSse<AiStreamEvent>(
        getFetch(),
        `${base}/_module/ai/stream`,
        {
          body: JSON.stringify(input),
          headers: { "content-type": "application/json" },
          method: "POST",
        },
        signal
      );
    },

    watchArtifact<T = unknown>(
      query: URLSearchParams,
      signal?: AbortSignal
    ): AsyncIterable<RelayEvent<T>> {
      return openSse<T>(
        getFetch(),
        `${base}/_module/artifacts/watch?${query}`,
        { method: "GET" },
        signal
      );
    },

    watchTheme(signal?: AbortSignal): AsyncIterable<RelayEvent<ThemeSnapshot>> {
      return openSse<ThemeSnapshot>(
        getFetch(),
        `${base}/_module/theme`,
        { method: "GET" },
        signal
      );
    },
  };
}

export const defaultGatewayClient: ModuleGatewayClient =
  createModuleGatewayClient();

export const {
  callArtifact,
  cancelAgent,
  runAgent,
  streamAgent,
  streamAi,
  watchArtifact,
  watchTheme,
} = defaultGatewayClient;
