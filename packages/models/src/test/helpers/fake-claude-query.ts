import type {
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type ClaudeCodeDriverOptions,
  createClaudeCodeDriver,
} from "@foundry/models/providers/claude-code";

export interface FakeClaudeQuery {
  close(): void;
  readonly closed: boolean;
  fail(error: Error): void;
  push(message: SDKMessage): void;
  readonly query: Query;
  readonly returned: boolean;
}

export interface FakeClaudeQueryHandlers {
  readonly interrupt?: () => Promise<void>;
  readonly onClose?: () => void;
  readonly stopTask?: (taskId: string) => Promise<void>;
}

type Entry =
  | { readonly kind: "done" }
  | { readonly error: Error; readonly kind: "error" }
  | {
      readonly ack?: () => void;
      readonly kind: "message";
      readonly message: SDKMessage;
    };

function createQueryChannel(
  handlers: FakeClaudeQueryHandlers = {},
  hooks: {
    readonly onBeforeClose?: () => void;
    readonly onBeforeNext?: () => void;
    readonly onDelivered?: (entry: Entry) => void;
  } = {}
) {
  const queue: Entry[] = [];
  let closed = false;
  let returned = false;
  let waiter: ((entry: Entry) => void) | undefined;

  const deliver = (entry: Entry) => {
    if (waiter) {
      const resolve = waiter;
      waiter = undefined;
      resolve(entry);
      return;
    }
    queue.push(entry);
  };

  const finish = (entry: Entry, notifyClose: boolean) => {
    if (closed) {
      return;
    }
    closed = true;
    hooks.onBeforeClose?.();
    if (notifyClose) {
      handlers.onClose?.();
    }
    deliver(entry);
  };
  const close = () => finish({ kind: "done" }, true);
  const fail = (error: Error) => finish({ error, kind: "error" }, false);

  const iterator: AsyncGenerator<SDKMessage, void> = {
    async [Symbol.asyncDispose]() {
      close();
    },
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      hooks.onBeforeNext?.();
      const entry =
        queue.shift() ??
        (closed
          ? ({ kind: "done" } as const)
          : await new Promise<Entry>((resolve) => {
              waiter = resolve;
            }));
      if (entry.kind === "done") {
        return { done: true, value: undefined };
      }
      if (entry.kind === "error") {
        throw entry.error;
      }
      hooks.onDelivered?.(entry);
      return { done: false, value: entry.message };
    },
    async return() {
      returned = true;
      close();
      return { done: true, value: undefined };
    },
    async throw(error) {
      close();
      throw error;
    },
  };

  const query = Object.assign(iterator, {
    close,
    interrupt: async () => {
      await handlers.interrupt?.();
    },
    stopTask: async (taskId: string) => {
      await handlers.stopTask?.(taskId);
    },
  }) as unknown as Query;

  return {
    close,
    get closed() {
      return closed;
    },
    deliver,
    fail,
    push(message: SDKMessage) {
      if (!closed) {
        deliver({ kind: "message", message });
      }
    },
    query,
    get returned() {
      return returned;
    },
  };
}

export function createFakeClaudeQuery(
  handlers: FakeClaudeQueryHandlers = {}
): FakeClaudeQuery {
  return createQueryChannel(handlers);
}

export function createScriptedClaudeQuery(
  script: (
    emit: (message: SDKMessage) => Promise<void>
  ) => Promise<void> | void,
  handlers: FakeClaudeQueryHandlers = {}
): { readonly query: Query; readonly returned: boolean } {
  let started = false;
  let pendingAck: (() => void) | undefined;
  const flushAck = () => {
    const ack = pendingAck;
    pendingAck = undefined;
    ack?.();
  };
  const channel = createQueryChannel(handlers, {
    onBeforeClose: flushAck,
    onBeforeNext: () => {
      flushAck();
      if (started) {
        return;
      }
      started = true;
      Promise.resolve()
        .then(() =>
          script((message) =>
            channel.closed
              ? Promise.resolve()
              : new Promise<void>((resolve) =>
                  channel.deliver({ ack: resolve, kind: "message", message })
                )
          )
        )
        .then(
          () => channel.close(),
          (error: unknown) =>
            channel.fail(
              error instanceof Error ? error : new Error(String(error))
            )
        );
    },
    onDelivered: (entry) => {
      if (entry.kind === "message") {
        pendingAck = entry.ack;
      }
    },
  });
  return channel;
}

const unregisteredHook = () => Promise.reject(new Error("hook not registered"));

type ClaudeHookName =
  | "PreToolUse"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "SubagentStart"
  | "SubagentStop"
  | "Stop";

export const claudeHook = (
  settings: Options | undefined,
  name: ClaudeHookName,
  data: Record<string, unknown>,
  ...rest: unknown[]
): Promise<unknown> =>
  (
    (settings?.hooks?.[name]?.[0]?.hooks[0] ?? unregisteredHook) as (
      ...args: unknown[]
    ) => Promise<unknown>
  )(data, ...rest);

export const claudeAsk = (
  settings: Options | undefined,
  toolName: string,
  input: Record<string, unknown>,
  context: Record<string, unknown>
) =>
  settings?.canUseTool?.(toolName, input, {
    requestId: "request",
    signal: new AbortController().signal,
    ...context,
  } as never);

type ScriptedClaudeTurn = (
  settings: Options,
  context: {
    readonly emit: (message: SDKMessage) => Promise<void>;
    readonly prompt: string | AsyncIterable<SDKUserMessage>;
  }
) => Promise<void> | void;

export function createScriptedClaudeDriver(
  script: ScriptedClaudeTurn,
  options: Partial<ClaudeCodeDriverOptions> = {},
  handlers: FakeClaudeQueryHandlers = {}
) {
  const seen: {
    options?: Options;
    prompt?: string | AsyncIterable<SDKUserMessage>;
    returned?: boolean;
  } = {};
  const driver = createClaudeCodeDriver({
    agentId: "agent-1",
    createQuery: ({ options: sdkOptions, prompt }) => {
      seen.options = sdkOptions;
      seen.prompt = prompt;
      const fake = createScriptedClaudeQuery(
        (emit) => script(sdkOptions ?? {}, { emit, prompt }),
        handlers
      );
      Object.defineProperty(seen, "returned", {
        configurable: true,
        get: () => fake.returned,
      });
      return fake.query;
    },
    cwd: "/workspace",
    modelId: "sonnet",
    spawnClaudeCodeProcess: () => {
      throw new Error("unused");
    },
    ...options,
  });
  return { driver, seen };
}
