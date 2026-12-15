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

export interface StrictJsonRpcCodec extends JsonRpcWireCodec {
  peekNextId(): JsonRpcId;
}

export interface StrictJsonRpcCodecOptions {
  readonly idPrefix?: string;
  readonly onDecodedMessage?: () => void;
  readonly onDecodedResponse?: (id: JsonRpcId) => void;
}

export interface JsonRpcCorrelatorOptions {
  readonly label: string;
  readonly timeoutError?: (method: string) => Error;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeStrictResponse(
  id: JsonRpcId,
  message: Record<string, unknown>
): JsonRpcIncoming {
  const hasResult = Object.hasOwn(message, "result");
  const hasError = Object.hasOwn(message, "error");
  if (hasResult === hasError) {
    throw new Error(
      "Expected JSON-RPC 2.0 response with exactly one of result or error."
    );
  }
  if (hasResult) {
    return { id, kind: "response", result: message.result };
  }
  if (!isPlainObject(message.error)) {
    throw new Error("Expected JSON-RPC 2.0 error object.");
  }
  const { code, data, message: errorMessage } = message.error;
  if (
    typeof code !== "number" ||
    !Number.isInteger(code) ||
    typeof errorMessage !== "string"
  ) {
    throw new Error("Invalid JSON-RPC 2.0 error object.");
  }
  return {
    error: {
      code,
      ...(data === undefined ? {} : { data }),
      message: errorMessage,
    },
    id,
    kind: "response",
  };
}

function encodeCodecMethods(
  strict: boolean,
  idPrefix?: string
): Pick<
  StrictJsonRpcCodec,
  | "encodeError"
  | "encodeNotification"
  | "encodeRequest"
  | "encodeResponse"
  | "nextId"
  | "peekNextId"
> {
  const version = strict ? { jsonrpc: "2.0" as const } : {};
  let nextNumericId = 1;
  const formatId = (value: number): JsonRpcId =>
    idPrefix === undefined ? value : `${idPrefix}${value}`;
  return {
    encodeError: (id, error) => ({
      ...version,
      error: {
        code: error.code,
        ...(error.data === undefined ? {} : { data: error.data }),
        message: error.message,
      },
      id,
    }),
    encodeNotification: (method, params) => ({
      ...version,
      method,
      ...(params === undefined ? {} : { params }),
    }),
    encodeRequest: (id, method, params) => ({
      ...version,
      id,
      method,
      ...(params === undefined ? {} : { params }),
    }),
    encodeResponse: (id, result) => ({ ...version, id, result }),
    nextId: () => {
      const id = formatId(nextNumericId);
      nextNumericId += 1;
      return id;
    },
    peekNextId: () => formatId(nextNumericId),
  };
}

export function createStrictJsonRpcCodec(
  options: StrictJsonRpcCodecOptions = {}
): StrictJsonRpcCodec {
  return {
    ...encodeCodecMethods(true, options.idPrefix),
    decode(message): JsonRpcIncoming {
      if (message.jsonrpc !== "2.0") {
        throw new Error("Expected JSON-RPC 2.0 frame.");
      }
      if (typeof message.method === "string") {
        const id = isRpcId(message.id) ? message.id : undefined;
        options.onDecodedMessage?.();
        return {
          ...(id === undefined ? {} : { id }),
          kind: "message",
          method: message.method,
          params: record(message.params),
        };
      }
      if (isRpcId(message.id)) {
        const decoded = decodeStrictResponse(message.id, message);
        options.onDecodedResponse?.(message.id);
        return decoded;
      }
      throw new Error("Invalid JSON-RPC 2.0 frame.");
    },
  };
}

export class JsonRpcCorrelator {
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly timeoutError: (method: string) => Error;

  constructor(options: JsonRpcCorrelatorOptions) {
    this.timeoutError =
      options.timeoutError ??
      ((method) =>
        new JsonRpcTimeoutError(
          method,
          `${options.label} request ${method} timed out.`
        ));
  }

  register(
    id: JsonRpcId,
    method: string,
    options?: JsonRpcRequestOptions
  ): {
    readonly promise: Promise<unknown>;
    readonly reject: (error: Error) => void;
  } {
    const promise = new Promise<unknown>((resolve, reject) => {
      const timer =
        options?.timeoutMs === undefined
          ? undefined
          : setTimeout(
              () => this.reject(id, this.timeoutError(method)),
              options.timeoutMs
            );
      this.pending.set(id, { reject, resolve, timer });
    });
    return { promise, reject: (error) => this.reject(id, error) };
  }

  private take(id: JsonRpcId): PendingRequest | undefined {
    const entry = this.pending.get(id);
    if (!entry) {
      return undefined;
    }
    this.pending.delete(id);
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
    }
    return entry;
  }

  settle(
    response: Extract<JsonRpcIncoming, { readonly kind: "response" }>,
    mapError?: (error: JsonRpcErrorObject) => Error
  ): void {
    const entry = this.take(response.id);
    if (!entry) {
      return;
    }
    if (response.error !== undefined) {
      entry.reject(
        mapError
          ? mapError(response.error)
          : new JsonRpcError(
              response.error.code,
              response.error.message,
              response.error.data
            )
      );
      return;
    }
    entry.resolve(response.result);
  }

  reject(id: JsonRpcId, error: Error): void {
    this.take(id)?.reject(error);
  }

  rejectAll(error: Error): void {
    for (const id of [...this.pending.keys()]) {
      this.reject(id, error);
    }
  }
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
  return {
    ...encodeCodecMethods(false),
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
  };
}

export class JsonRpcPeer {
  private readonly correlator: JsonRpcCorrelator;
  private readonly channel: CliLineChannel;
  private readonly codec: JsonRpcWireCodec;
  private readonly options: JsonRpcPeerOptions;
  private readonly notifyClose: (error: Error) => void;
  private delivery: Promise<void> = Promise.resolve();
  private closeNotified: boolean;

  constructor(child: CliProcess, options: JsonRpcPeerOptions) {
    this.options = options;
    this.codec = options.codec ?? createStandardCodec();
    this.correlator = new JsonRpcCorrelator({ label: options.label });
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
        this.correlator.rejectAll(error);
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
    const { promise, reject } = this.correlator.register(id, method, options);
    this.channel.writeLine(serialized).catch(() => {
      reject(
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
      const onError = () =>
        this.fail(
          new Error(
            this.options.receiveErrorMessage ??
              `${this.options.label} message handling failed.`
          )
        );
      if (id !== undefined) {
        this.delivery
          .then(() => this.options.onMessage?.(method, params, id))
          .catch(onError);
        return;
      }
      this.delivery = this.delivery
        .then(() => this.options.onMessage?.(method, params, id))
        .catch(onError);
      return;
    }
    if (incoming.kind === "response") {
      this.correlator.settle(incoming);
    }
  }
}
