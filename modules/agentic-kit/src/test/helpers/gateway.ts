import type {
  ArtifactListPage,
  BoundArtifact,
  CreatedArtifact,
  SaveAnswer,
  WatchEvent,
} from "@foundry/agentic-kit/draft";
import type { RelayEvent } from "@foundry/agentic-kit/program";
import {
  type AgentCancelInput,
  type AgentCancelResult,
  type AgentRunInput,
  type AgentRunResult,
  type AgentStreamEvent,
  type AiStreamEvent,
  type AiStreamInput,
  GatewayRelayError,
  type ModuleGatewayClient,
  type ThemeSnapshot,
} from "@foundry/agentic-kit/view";

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly reject: (reason?: unknown) => void;
  readonly resolve: (value: T) => void;
}

export function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

export interface ScriptedStream<T> {
  readonly complete: () => void;
  readonly error: (code: string, message?: string) => void;
  readonly isClosed: () => boolean;
  readonly push: (event: T) => void;
  readonly stream: (signal?: AbortSignal) => AsyncIterable<RelayEvent<T>>;
}

export function createScriptedStream<T>(): ScriptedStream<T> {
  const buffered: RelayEvent<T>[] = [];
  let waiter: Deferred<RelayEvent<T> | null> | null = null;
  let closed = false;

  function enqueue(frame: RelayEvent<T>): void {
    if (closed) {
      return;
    }
    if (frame.kind === "gateway-complete" || frame.kind === "gateway-error") {
      closed = true;
    }
    if (waiter) {
      const current = waiter;
      waiter = null;
      current.resolve(frame);
      return;
    }
    buffered.push(frame);
  }

  async function pullNext(signal?: AbortSignal): Promise<RelayEvent<T> | null> {
    if (signal?.aborted) {
      return null;
    }
    const next = buffered.shift();
    if (next) {
      return next;
    }
    if (closed) {
      return null;
    }
    waiter = createDeferred<RelayEvent<T> | null>();
    const arrived = await waiter.promise;
    return signal?.aborted ? null : arrived;
  }

  return {
    complete() {
      enqueue({ kind: "gateway-complete" });
    },
    error(code, message) {
      enqueue({
        code,
        kind: "gateway-error",
        message: message ?? code,
      });
    },
    isClosed: () => closed,
    push(event) {
      enqueue({ event, kind: "gateway-event" });
    },
    async *stream(signal?: AbortSignal): AsyncGenerator<RelayEvent<T>> {
      const onAbort = () => {
        closed = true;
        if (waiter) {
          const current = waiter;
          waiter = null;
          current.resolve(null);
        }
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        for (;;) {
          const frame = await pullNext(signal);
          if (!frame) {
            return;
          }
          yield frame;
          if (
            frame.kind === "gateway-complete" ||
            frame.kind === "gateway-error"
          ) {
            return;
          }
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}

export interface FakeGatewayArtifactHandlers {
  binding?: (
    input: unknown,
    signal?: AbortSignal
  ) => BoundArtifact | Promise<BoundArtifact>;
  create?: (
    input: unknown,
    signal?: AbortSignal
  ) => CreatedArtifact | Promise<CreatedArtifact>;
  files?: (
    input: unknown,
    signal?: AbortSignal
  ) => ArtifactListPage | Promise<ArtifactListPage>;
  read?: (input: unknown, signal?: AbortSignal) => unknown | Promise<unknown>;
  save?: (
    input: unknown,
    signal?: AbortSignal
  ) => SaveAnswer | Promise<SaveAnswer>;
  [alias: string]:
    | ((input: unknown, signal?: AbortSignal) => unknown | Promise<unknown>)
    | undefined;
}

export interface FakeGateway {
  readonly agentCancels: AgentCancelInput[];
  readonly agentRuns: AgentRunInput[];
  readonly aiInputs: AiStreamInput[];
  readonly artifactCalls: Array<{
    readonly alias: string;
    readonly input: unknown;
  }>;
  readonly client: ModuleGatewayClient;
  readonly handlers: FakeGatewayArtifactHandlers;
  readonly queueAgentRun: (
    resolver: (
      input: AgentRunInput,
      signal?: AbortSignal
    ) => AgentRunResult | Promise<AgentRunResult>
  ) => void;
  readonly queueAgentStream: (
    execution?: string
  ) => ScriptedStream<AgentStreamEvent>;
  readonly queueAiStream: () => ScriptedStream<AiStreamEvent>;
  readonly queueThemeStream: () => ScriptedStream<ThemeSnapshot>;
  readonly queueWatchStream: () => ScriptedStream<WatchEvent>;
  readonly setCancelHandler: (
    handler: (
      input: AgentCancelInput
    ) => AgentCancelResult | Promise<AgentCancelResult>
  ) => void;
  readonly watchQueries: URLSearchParams[];
}

export function createFakeGateway(
  initialHandlers?: FakeGatewayArtifactHandlers
): FakeGateway {
  const artifactCalls: Array<{
    readonly alias: string;
    readonly input: unknown;
  }> = [];
  const aiInputs: AiStreamInput[] = [];
  const agentRuns: AgentRunInput[] = [];
  const agentCancels: AgentCancelInput[] = [];
  const watchQueries: URLSearchParams[] = [];

  const aiStreams: ScriptedStream<AiStreamEvent>[] = [];
  const agentRunResolvers: Array<
    (
      input: AgentRunInput,
      signal?: AbortSignal
    ) => AgentRunResult | Promise<AgentRunResult>
  > = [];
  const agentStreamsByExec = new Map<
    string,
    ScriptedStream<AgentStreamEvent>
  >();
  const fallbackAgentStreams: ScriptedStream<AgentStreamEvent>[] = [];
  const watchStreams: ScriptedStream<WatchEvent>[] = [];
  const themeStreams: ScriptedStream<ThemeSnapshot>[] = [];
  const createdByRequest = new Map<string, CreatedArtifact>();

  let cancelHandler: (
    input: AgentCancelInput
  ) => AgentCancelResult | Promise<AgentCancelResult> = () => ({
    status: "cancelled",
  });

  const handlers: FakeGatewayArtifactHandlers = {
    create(rawInput) {
      const input = rawInput as {
        readonly content: string;
        readonly mime: string;
        readonly name: string;
        readonly path: string;
        readonly request: string;
      };
      const existing = createdByRequest.get(input.request);
      if (existing) {
        return { ...existing, retried: true };
      }
      const created: CreatedArtifact = {
        artifactId: `art-${String(createdByRequest.size + 1)}`,
        binding: null,
        bytes: new TextEncoder().encode(input.content).byteLength,
        contentId: `cnt-${String(createdByRequest.size + 1)}`,
        digest: `sha256:${input.request}`,
        evidence: "recorded",
        mode: "write",
        path: input.path,
        retried: false,
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      createdByRequest.set(input.request, created);
      return created;
    },
    ...initialHandlers,
  };

  const client: ModuleGatewayClient = {
    async callArtifact<T = unknown>(
      alias: string,
      input: unknown,
      signal?: AbortSignal
    ): Promise<T> {
      signal?.throwIfAborted();
      artifactCalls.push({ alias, input });
      const handler = handlers[alias];
      if (!handler) {
        throw new GatewayRelayError(
          "unknown-alias",
          `No fake handler registered for "${alias}"`
        );
      }
      return (await handler(input, signal)) as T;
    },

    async cancelAgent(input, signal) {
      signal?.throwIfAborted();
      agentCancels.push(input);
      return await cancelHandler(input);
    },

    async runAgent(input, signal) {
      signal?.throwIfAborted();
      agentRuns.push(input);
      const resolver = agentRunResolvers.shift();
      if (!resolver) {
        throw new GatewayRelayError(
          "provider-failure",
          "No fake agentRun queued"
        );
      }
      return await resolver(input, signal);
    },

    streamAgent(execution, signal) {
      const stream =
        agentStreamsByExec.get(execution) ?? fallbackAgentStreams.shift();
      if (!stream) {
        const failed = createScriptedStream<AgentStreamEvent>();
        failed.error(
          "provider-failure",
          `No fake agentStream for "${execution}"`
        );
        return failed.stream(signal);
      }
      return stream.stream(signal);
    },

    streamAi(input, signal) {
      aiInputs.push(input);
      const stream = aiStreams.shift();
      if (!stream) {
        const failed = createScriptedStream<AiStreamEvent>();
        failed.error("provider-failure", "No fake aiStream queued");
        return failed.stream(signal);
      }
      return stream.stream(signal);
    },

    watchArtifact<T = unknown>(query: URLSearchParams, signal?: AbortSignal) {
      watchQueries.push(new URLSearchParams(query));
      const stream = watchStreams.shift();
      if (!stream) {
        const empty = createScriptedStream<WatchEvent>();
        empty.complete();
        return empty.stream(signal) as AsyncIterable<RelayEvent<T>>;
      }
      return stream.stream(signal) as AsyncIterable<RelayEvent<T>>;
    },

    watchTheme(signal) {
      const stream = themeStreams.shift();
      if (!stream) {
        const empty = createScriptedStream<ThemeSnapshot>();
        empty.complete();
        return empty.stream(signal);
      }
      return stream.stream(signal);
    },
  };

  return {
    agentCancels,
    agentRuns,
    aiInputs,
    artifactCalls,
    client,
    handlers,
    queueAgentRun(resolver) {
      agentRunResolvers.push(resolver);
    },
    queueAgentStream(execution) {
      const stream = createScriptedStream<AgentStreamEvent>();
      if (execution) {
        agentStreamsByExec.set(execution, stream);
      } else {
        fallbackAgentStreams.push(stream);
      }
      return stream;
    },
    queueAiStream() {
      const stream = createScriptedStream<AiStreamEvent>();
      aiStreams.push(stream);
      return stream;
    },
    queueThemeStream() {
      const stream = createScriptedStream<ThemeSnapshot>();
      themeStreams.push(stream);
      return stream;
    },
    queueWatchStream() {
      const stream = createScriptedStream<WatchEvent>();
      watchStreams.push(stream);
      return stream;
    },
    setCancelHandler(handler) {
      cancelHandler = handler;
    },
    watchQueries,
  };
}
