import type { CliProcess } from "../harness/cli-process";
import {
  JsonRpcError,
  type JsonRpcErrorObject,
  type JsonRpcId,
  type JsonRpcIncoming,
  JsonRpcPeer,
  type JsonRpcRequestOptions,
  JsonRpcTimeoutError,
  type JsonRpcWireCodec,
} from "../harness/json-rpc";
import { record } from "../harness/payload";
import type { AcpProtocolCapabilities } from "./types";

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const DEFAULT_ERROR_CODE = -32_000;
const METHOD_NOT_FOUND_CODE = -32_601;
const SESSION_NOT_FOUND_CODE = -32_002;
const SESSION_EXPIRED_PATTERN =
  /session[^.\n]*(?:not found|expired|does not exist)|(?:unknown|missing|invalid|no such)[^.\n]*session/i;

export interface AcpJsonRpcCodec extends JsonRpcWireCodec {
  peekNextId(): JsonRpcId;
}

interface StrictCodecHooks {
  readonly onDecodedMessage?: () => void;
  readonly onDecodedResponse?: (id: JsonRpcId) => void;
}

function isRpcId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || typeof value === "number";
}

function decodeStrictResponse(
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

function createAcpJsonRpcCodec(hooks: StrictCodecHooks = {}): AcpJsonRpcCodec {
  let nextNumericId = 1;
  return {
    decode(message): JsonRpcIncoming {
      if (message.jsonrpc !== "2.0") {
        throw new Error("Expected JSON-RPC 2.0 frame.");
      }
      if (typeof message.method === "string") {
        const id = isRpcId(message.id) ? message.id : undefined;
        hooks.onDecodedMessage?.();
        return {
          ...(id === undefined ? {} : { id }),
          kind: "message",
          method: message.method,
          params: record(message.params),
        };
      }
      if (isRpcId(message.id)) {
        hooks.onDecodedResponse?.(message.id);
        return decodeStrictResponse(message.id, message);
      }
      return { kind: "ignore" };
    },
    encodeError(id, error) {
      return {
        error: {
          code: error.code,
          ...(error.data === undefined ? {} : { data: error.data }),
          message: error.message,
        },
        id,
        jsonrpc: "2.0",
      };
    },
    encodeNotification(method, params) {
      return {
        jsonrpc: "2.0",
        method,
        ...(params === undefined ? {} : { params }),
      };
    },
    encodeRequest(id, method, params) {
      return {
        id,
        jsonrpc: "2.0",
        method,
        ...(params === undefined ? {} : { params }),
      };
    },
    encodeResponse(id, result) {
      return {
        id,
        jsonrpc: "2.0",
        result,
      };
    },
    nextId() {
      const id = nextNumericId;
      nextNumericId += 1;
      return id;
    },
    peekNextId() {
      return nextNumericId;
    },
  };
}

export function isAcpSessionNotFoundError(error: unknown): boolean {
  if (!(error instanceof JsonRpcError)) {
    return false;
  }
  if (error.code === SESSION_NOT_FOUND_CODE) {
    return true;
  }
  if (SESSION_EXPIRED_PATTERN.test(error.message)) {
    return true;
  }
  if (typeof error.data === "string") {
    return SESSION_EXPIRED_PATTERN.test(error.data);
  }
  const data = record(error.data);
  return (
    (typeof data.message === "string" &&
      SESSION_EXPIRED_PATTERN.test(data.message)) ||
    (typeof data.details === "string" &&
      SESSION_EXPIRED_PATTERN.test(data.details)) ||
    data.code === "SESSION_NOT_FOUND"
  );
}

function isCapabilityEnabled(value: unknown): boolean {
  return value === true || (typeof value === "object" && value !== null);
}

export function parseAcpCapabilities(
  response: unknown,
  fallbackProtocolVersion: number
): AcpProtocolCapabilities {
  const payload = record(response);
  const agentCapabilities = record(payload.agentCapabilities);
  const mcpCapabilities = record(agentCapabilities.mcpCapabilities);
  const promptCapabilities = record(agentCapabilities.promptCapabilities);
  const sessionCapabilities = record(agentCapabilities.sessionCapabilities);
  const metaCapabilities = record(agentCapabilities._meta);
  const protocolVersion =
    typeof payload.protocolVersion === "number" &&
    Number.isFinite(payload.protocolVersion)
      ? payload.protocolVersion
      : fallbackProtocolVersion;
  return {
    loadSession: isCapabilityEnabled(agentCapabilities.loadSession),
    mcpAcp:
      isCapabilityEnabled(mcpCapabilities.acp) ||
      isCapabilityEnabled(metaCapabilities.mcpOverAcp),
    mcpHttp: isCapabilityEnabled(mcpCapabilities.http),
    mcpSse: isCapabilityEnabled(mcpCapabilities.sse),
    mcpStdio: isCapabilityEnabled(mcpCapabilities.stdio),
    promptAudio: isCapabilityEnabled(promptCapabilities.audio),
    promptEmbeddedContext: isCapabilityEnabled(
      promptCapabilities.embeddedContext
    ),
    promptImage: isCapabilityEnabled(promptCapabilities.image),
    protocolVersion,
    resumeSession: isCapabilityEnabled(sessionCapabilities.resume),
  };
}

interface DeliveryWaiter {
  readonly resolve: () => void;
  readonly target: number;
}

export class AcpConnection {
  private readonly codec: AcpJsonRpcCodec;
  private readonly label: string;
  private readonly peer: JsonRpcPeer;
  private readonly responseWatermarks = new Map<JsonRpcId, number>();
  private readonly responseHooks = new Map<
    JsonRpcId,
    (watermark: number) => void
  >();
  private readonly waiters: DeliveryWaiter[] = [];
  private decodedMessages = 0;
  private deliveredMessages = 0;

  constructor(
    child: CliProcess,
    options: {
      readonly label: string;
      readonly onClose?: (error: Error) => void;
      readonly onMessage: (
        method: string,
        params: Record<string, unknown>,
        id?: JsonRpcId,
        seq?: number
      ) => void | Promise<void>;
      readonly signal: AbortSignal;
    }
  ) {
    this.label = options.label;
    this.codec = createAcpJsonRpcCodec({
      onDecodedMessage: () => {
        this.decodedMessages += 1;
      },
      onDecodedResponse: (id) => {
        this.responseWatermarks.set(id, this.decodedMessages);
        const hook = this.responseHooks.get(id);
        if (hook !== undefined) {
          this.responseHooks.delete(id);
          hook(this.decodedMessages);
        }
      },
    });
    this.peer = new JsonRpcPeer(child, {
      codec: this.codec,
      invalidLineMessage: `${options.label} emitted invalid JSON-RPC 2.0 frame.`,
      label: options.label,
      maxLineBytes: MAX_FRAME_BYTES,
      onClose: (error) => {
        this.responseWatermarks.clear();
        this.responseHooks.clear();
        this.releaseAllWaiters();
        options.onClose?.(error);
      },
      onMessage: async (method, params, id) => {
        const seq = this.deliveredMessages + 1;
        try {
          await options.onMessage(method, params, id, seq);
        } finally {
          this.deliveredMessages = seq;
          this.flushWaiters();
        }
      },
      receiveErrorMessage: `${options.label} host request failed.`,
      signal: options.signal,
    });
  }

  get closed(): boolean {
    return this.peer.closed;
  }

  get settled(): Promise<void> {
    return this.peer.settled;
  }

  async requestRaw(
    method: string,
    params?: unknown,
    options?: JsonRpcRequestOptions & {
      readonly onResponseDecoded?: (watermark: number) => void;
    }
  ): Promise<unknown> {
    const id = this.codec.peekNextId();
    if (options?.onResponseDecoded !== undefined) {
      this.responseHooks.set(id, options.onResponseDecoded);
    }
    try {
      const result = await this.peer.request(method, params, options);
      const watermark = this.responseWatermarks.get(id);
      this.responseWatermarks.delete(id);
      if (watermark !== undefined) {
        await this.waitForDelivered(watermark);
      }
      return result;
    } catch (error) {
      this.responseWatermarks.delete(id);
      this.responseHooks.delete(id);
      throw error;
    }
  }

  request(
    method: string,
    params?: unknown,
    options?: JsonRpcRequestOptions
  ): Promise<unknown> {
    return this.requestRaw(method, params, options).catch((error: unknown) => {
      if (error instanceof JsonRpcError) {
        throw new Error(`${this.label} request ${method} failed.`);
      }
      if (error instanceof JsonRpcTimeoutError) {
        throw new Error(`${this.label} request ${method} timed out.`);
      }
      throw error;
    });
  }

  notify(method: string, params?: unknown): Promise<void> {
    return this.peer.notify(method, params).catch(() => undefined);
  }

  respond(id: JsonRpcId, result: unknown): Promise<void> {
    return this.peer.respond(id, result).catch(() => undefined);
  }

  respondError(id: JsonRpcId, error: JsonRpcErrorObject): Promise<void> {
    return this.peer.respondError(id, error).catch(() => undefined);
  }

  rejectUnsupported(id: JsonRpcId, method: string): Promise<void> {
    return this.respondError(id, {
      code: METHOD_NOT_FOUND_CODE,
      message: `Unsupported ACP host request: ${method}`,
    });
  }

  close(error = new Error(`${this.label} connection closed.`)): void {
    this.peer.close(error);
  }

  private waitForDelivered(target: number): Promise<void> {
    if (this.deliveredMessages >= target || this.peer.closed) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiters.push({ resolve, target });
    });
  }

  private flushWaiters(): void {
    for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
      const waiter = this.waiters[index];
      if (waiter && this.deliveredMessages >= waiter.target) {
        this.waiters.splice(index, 1);
        waiter.resolve();
      }
    }
  }

  private releaseAllWaiters(): void {
    while (this.waiters.length > 0) {
      this.waiters.pop()?.resolve();
    }
  }
}
