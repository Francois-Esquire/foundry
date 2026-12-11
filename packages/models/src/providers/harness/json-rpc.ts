import {
  CliLineChannel,
  type CliProcess,
  drainDeliveryOnExit,
} from "./cli-process";
import { record } from "./payload";

const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;
const DEFAULT_ERROR_CODE = -32_000;

export type JsonRpcId = string | number;

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly data?: unknown;
  readonly message: string;
}

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "JsonRpcError";
    this.code = code;
    if (data !== undefined) {
      this.data = data;
    }
  }
}

export class JsonRpcTimeoutError extends Error {
  readonly method: string;

  constructor(method: string, message: string) {
    super(message);
    this.name = "JsonRpcTimeoutError";
    this.method = method;
  }
}

export interface JsonRpcRequestOptions {
  readonly timeoutMs?: number;
}

export type JsonRpcIncoming =
  | {
      readonly id?: JsonRpcId;
      readonly kind: "message";
      readonly method: string;
      readonly params: Record<string, unknown>;
    }
  | {
      readonly error?: JsonRpcErrorObject;
      readonly id: JsonRpcId;
      readonly kind: "response";
      readonly result?: unknown;
    }
  | { readonly kind: "ignore" };

export interface JsonRpcWireCodec {
  decode(message: Record<string, unknown>): JsonRpcIncoming;
  encodeError(id: JsonRpcId, error: JsonRpcErrorObject): unknown;
  encodeNotification(method: string, params?: unknown): unknown;
  encodeRequest(id: JsonRpcId, method: string, params?: unknown): unknown;
  encodeResponse(id: JsonRpcId, result: unknown): unknown;
  nextId(): JsonRpcId;
}

export interface JsonRpcPeerOptions {
  readonly codec?: JsonRpcWireCodec;
  readonly exitDrainTimeoutMs?: number;
  readonly invalidLineMessage?: string;
  readonly label: string;
  readonly maxLineBytes?: number;
  readonly maxStderrBytes?: number;
  readonly onClose?: (error: Error) => void;
  readonly onMessage?: (
    method: string,
    params: Record<string, unknown>,
    id?: JsonRpcId
  ) => void | Promise<void>;
  readonly receiveErrorMessage?: string;
  readonly signal: AbortSignal;
}

interface PendingRequest {
  readonly reject: (error: Error) => void;
  readonly resolve: (result: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout> | undefined;
}

function isRpcId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || typeof value === "number";
}

function decodeStandardResponse(
  id: JsonRpcId,
  message: Record<string, unknown>
): JsonRpcIncoming {
  if (message.error === undefined || message.error === null) {
    return { id, kind: "response", result: message.result };
  }
  const error = record(message.error);
  return {
    error: {
      code: typeof error.code === "number" ? error.code : DEFAULT_ERROR_CODE,
      ...(error.data === undefined ? {} : { data: error.data }),
      message:
        typeof error.message === "string" ? error.message : "JSON-RPC error",
    },
    id,
    kind: "response",
  };
}

function createStandardCodec(): JsonRpcWireCodec {
  let nextNumericId = 1;
  return {
    decode(message): JsonRpcIncoming {
      if (typeof message.method === "string") {
        const id = isRpcId(message.id) ? message.id : undefined;
        return {
          ...(id === undefined ? {} : { id }),
          kind: "message",
          method: message.method,
          params: record(message.params),
        };
      }
      return isRpcId(message.id)
        ? decodeStandardResponse(message.id, message)
        : { kind: "ignore" };
    },
    encodeError(id, error) {
      return {
        error: {
          code: error.code,
          ...(error.data === undefined ? {} : { data: error.data }),
          message: error.message,
        },
        id,
      };
    },
    encodeNotification(method, params) {
      return { method, ...(params === undefined ? {} : { params }) };
    },
    encodeRequest(id, method, params) {
      return { id, method, ...(params === undefined ? {} : { params }) };
    },
    encodeResponse(id, result) {
      return { id, result };
    },
    nextId() {
      const id = nextNumericId;
      nextNumericId += 1;
      return id;
    },
  };
}

export class JsonRpcPeer {
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly channel: CliLineChannel;
  private readonly codec: JsonRpcWireCodec;
  private readonly options: JsonRpcPeerOptions;
  private readonly notifyClose: (error: Error) => void;
  private delivery: Promise<void> = Promise.resolve();
  private closeNotified: boolean;

  constructor(child: CliProcess, options: JsonRpcPeerOptions) {
    this.options = options;
    this.codec = options.codec ?? createStandardCodec();
    this.closeNotified = false;
    this.notifyClose = (error) => {
      if (this.closeNotified) {
        return;
      }
      this.closeNotified = true;
      options.onClose?.(error);
    };
    this.channel = new CliLineChannel(child, {
      ...(options.exitDrainTimeoutMs === undefined
        ? {}
        : { exitDrainTimeoutMs: options.exitDrainTimeoutMs }),
      label: options.label,
      maxLineBytes: options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
      ...(options.maxStderrBytes === undefined
        ? {}
        : { maxStderrBytes: options.maxStderrBytes }),
      onClose: (error, reason) => {
        this.rejectAllPending(error);
        if (reason === "exited") {
          drainDeliveryOnExit(this.delivery, options.signal, () =>
            this.notifyClose(error)
          );
          return;
        }
        this.notifyClose(error);
      },
      onLine: (line) => {
        this.handleLine(line);
      },
      signal: options.signal,
    });
  }

  get closed(): boolean {
    return this.channel.closed;
  }

  get settled(): Promise<void> {
    return this.channel.settled;
  }

  get stderrTail(): string {
    return this.channel.stderrTail;
  }

  request(
    method: string,
    params?: unknown,
    options?: JsonRpcRequestOptions
  ): Promise<unknown> {
    if (this.channel.closed) {
      return Promise.reject(
        new Error(`${this.options.label} connection is closed.`)
      );
    }
    const id = this.codec.nextId();
    let serialized: string;
    try {
      serialized = this.serialize(this.codec.encodeRequest(id, method, params));
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error))
      );
    }
    if (this.channel.closed) {
      return Promise.reject(
        new Error(`${this.options.label} connection is closed.`)
      );
    }
    const promise = new Promise<unknown>((resolve, reject) => {
      const timer =
        options?.timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              this.rejectPending(
                id,
                new JsonRpcTimeoutError(
                  method,
                  `${this.options.label} request ${method} timed out.`
                )
              );
            }, options.timeoutMs);
      this.pending.set(id, { reject, resolve, timer });
    });
    this.channel.writeLine(serialized).catch(() => {
      this.rejectPending(
        id,
        new Error(
          this.channel.closed
            ? `${this.options.label} connection is closed.`
            : `${this.options.label} stdin transport failed.`
        )
      );
    });
    return promise;
  }

  notify(method: string, params?: unknown): Promise<void> {
    return this.write(() => this.codec.encodeNotification(method, params));
  }

  respond(id: JsonRpcId, result: unknown): Promise<void> {
    return this.write(() => this.codec.encodeResponse(id, result));
  }

  respondError(id: JsonRpcId, error: JsonRpcErrorObject): Promise<void> {
    return this.write(() => this.codec.encodeError(id, error));
  }

  close(error = new Error(`${this.options.label} connection closed.`)): void {
    this.channel.close(error);
    this.notifyClose(error);
  }

  private serialize(message: unknown): string {
    const serialized = JSON.stringify(message);
    if (typeof serialized !== "string") {
      throw new Error(`${this.options.label} message could not be serialized.`);
    }
    return serialized;
  }

  private write(encode: () => unknown): Promise<void> {
    if (this.channel.closed) {
      return Promise.reject(
        new Error(`${this.options.label} connection is closed.`)
      );
    }
    let serialized: string;
    try {
      serialized = this.serialize(encode());
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error))
      );
    }
    return this.channel.writeLine(serialized);
  }

  private fail(error: Error): void {
    this.channel.close(error);
  }

  private rejectPending(id: JsonRpcId, error: Error): void {
    const entry = this.pending.get(id);
    if (!entry) {
      return;
    }
    this.pending.delete(id);
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
    }
    entry.reject(error);
  }

  private rejectAllPending(error: Error): void {
    for (const entry of this.pending.values()) {
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer);
      }
      entry.reject(error);
    }
    this.pending.clear();
  }

  private handleLine(line: string): void {
    let incoming: JsonRpcIncoming;
    try {
      incoming = this.codec.decode(record(JSON.parse(line)));
    } catch {
      this.fail(
        new Error(
          this.options.invalidLineMessage ??
            `${this.options.label} emitted invalid JSON.`
        )
      );
      return;
    }
    if (incoming.kind === "message") {
      const { id, method, params } = incoming;
      this.delivery = this.delivery
        .then(() => this.options.onMessage?.(method, params, id))
        .catch(() =>
          this.fail(
            new Error(
              this.options.receiveErrorMessage ??
                `${this.options.label} message handling failed.`
            )
          )
        );
      return;
    }
    if (incoming.kind === "response") {
      this.settleResponse(incoming);
    }
  }

  private settleResponse(
    response: Extract<JsonRpcIncoming, { readonly kind: "response" }>
  ): void {
    const entry = this.pending.get(response.id);
    if (!entry) {
      return;
    }
    this.pending.delete(response.id);
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
    }
    if (response.error !== undefined) {
      entry.reject(
        new JsonRpcError(
          response.error.code,
          response.error.message,
          response.error.data
        )
      );
      return;
    }
    entry.resolve(response.result);
  }
}
