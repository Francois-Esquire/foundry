import type { Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";

export interface FakeClaudeQuery {
  close(): void;
  readonly closed: boolean;
  fail(error: Error): void;
  push(message: SDKMessage): void;
  readonly query: Query;
  readonly returned: boolean;
}

type Entry =
  | { readonly kind: "done" }
  | { readonly error: Error; readonly kind: "error" }
  | {
      readonly ack?: () => void;
      readonly kind: "message";
      readonly message: SDKMessage;
    };

export function createFakeClaudeQuery(
  handlers: {
    readonly interrupt?: () => Promise<void>;
    readonly onClose?: () => void;
    readonly stopTask?: (taskId: string) => Promise<void>;
  } = {}
): FakeClaudeQuery {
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

  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    handlers.onClose?.();
    deliver({ kind: "done" });
  };

  const nextEntry = (): Promise<Entry> => {
    const queued = queue.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    if (closed) {
      return Promise.resolve({ kind: "done" });
    }
    return new Promise<Entry>((resolve) => {
      waiter = resolve;
    });
  };

  const iterator: AsyncGenerator<SDKMessage, void> = {
    async [Symbol.asyncDispose]() {
      close();
    },
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      const entry = await nextEntry();
      if (entry.kind === "done") {
        return { done: true, value: undefined };
      }
      if (entry.kind === "error") {
        throw entry.error;
      }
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
    fail(error) {
      if (closed) {
        return;
      }
      closed = true;
      deliver({ error, kind: "error" });
    },
    push(message) {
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

export function createScriptedClaudeQuery(
  script: (
    emit: (message: SDKMessage) => Promise<void>
  ) => Promise<void> | void,
  handlers: {
    readonly interrupt?: () => Promise<void>;
    readonly onClose?: () => void;
    readonly stopTask?: (taskId: string) => Promise<void>;
  } = {}
): { readonly query: Query; readonly returned: boolean } {
  const queue: Entry[] = [];
  let started = false;
  let closed = false;
  let returned = false;
  let waiter: ((entry: Entry) => void) | undefined;
  let pendingAck: (() => void) | undefined;

  const deliver = (entry: Entry) => {
    if (waiter) {
      const resolve = waiter;
      waiter = undefined;
      resolve(entry);
      return;
    }
    queue.push(entry);
  };

  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    const ack = pendingAck;
    pendingAck = undefined;
    ack?.();
    handlers.onClose?.();
    deliver({ kind: "done" });
  };

  const emit = (message: SDKMessage): Promise<void> => {
    if (closed) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      deliver({ ack: resolve, kind: "message", message });
    });
  };

  const start = () => {
    if (started) {
      return;
    }
    started = true;
    Promise.resolve()
      .then(() => script(emit))
      .then(
        () => close(),
        (error: unknown) => {
          if (closed) {
            return;
          }
          closed = true;
          const ack = pendingAck;
          pendingAck = undefined;
          ack?.();
          deliver({
            error: error instanceof Error ? error : new Error(String(error)),
            kind: "error",
          });
        }
      );
  };

  const nextEntry = (): Promise<Entry> => {
    const queued = queue.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    if (closed) {
      return Promise.resolve({ kind: "done" });
    }
    return new Promise<Entry>((resolve) => {
      waiter = resolve;
    });
  };

  const iterator: AsyncGenerator<SDKMessage, void> = {
    async [Symbol.asyncDispose]() {
      close();
    },
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      const ack = pendingAck;
      pendingAck = undefined;
      ack?.();
      start();
      const entry = await nextEntry();
      if (entry.kind === "done") {
        return { done: true, value: undefined };
      }
      if (entry.kind === "error") {
        throw entry.error;
      }
      pendingAck = entry.ack;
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
    query,
    get returned() {
      return returned;
    },
  };
}
