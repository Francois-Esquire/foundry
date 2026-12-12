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
const METHOD_NOT_FOUND_CODE = -32_601;
const SESSION_NOT_FOUND_CODE = -32_002;
const SESSION_EXPIRED_PATTERN =
  /session[^.\n]*(?:not found|expired|does not exist)|(?:no such|unknown) session\b/i;

const MAX_QUIET_WINDOW_MS = 5000;

export function clampQuietWindowMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(Math.floor(value), MAX_QUIET_WINDOW_MS);
}

export interface QuietWindowHandle {
  readonly bump: () => void;
  readonly cancel: () => void;
  readonly done: Promise<void>;
}

export function startQuietWindow(
  quietMs: number,
  signal: AbortSignal
): QuietWindowHandle {
  if (quietMs <= 0 || signal.aborted) {
    return {
      bump: () => undefined,
      cancel: () => undefined,
      done: Promise.resolve(),
    };
  }
  let finished = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const finish = () => {
    if (finished) {
      return;
    }
    finished = true;
    clearTimeout(quietTimer);
    clearTimeout(capTimer);
    signal.removeEventListener("abort", finish);
    resolveDone();
  };
  let quietTimer = setTimeout(finish, quietMs);
  const capTimer = setTimeout(finish, MAX_QUIET_WINDOW_MS);
  signal.addEventListener("abort", finish, { once: true });
  return {
    bump: () => {
      if (finished) {
        return;
      }
      clearTimeout(quietTimer);
      quietTimer = setTimeout(finish, quietMs);
    },
    cancel: finish,
    done,
  };
}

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
        const decoded = decodeStrictResponse(message.id, message);
        hooks.onDecodedResponse?.(message.id);
        return decoded;
      }
      throw new Error("Invalid JSON-RPC 2.0 frame.");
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
  expectedProtocolVersion: number,
  acceptedProtocolVersions?: readonly number[]
): AcpProtocolCapabilities {
  const allowedVersions = acceptedProtocolVersions ?? [expectedProtocolVersion];
  if (
    allowedVersions.length === 0 ||
    allowedVersions.some(
      (version) =>
        typeof version !== "number" ||
        !Number.isSafeInteger(version) ||
        version < 1
    )
  ) {
    throw new Error(
      "ACP acceptedProtocolVersions must contain positive safe integers."
    );
  }
  const payload = record(response);
  const { protocolVersion } = payload;
  if (
    typeof protocolVersion !== "number" ||
    !Number.isSafeInteger(protocolVersion) ||
    protocolVersion < 1 ||
    !allowedVersions.includes(protocolVersion)
  ) {
    throw new Error(
      `Unsupported ACP protocolVersion: expected ${allowedVersions.join(" or ")}, received ${String(protocolVersion)}.`
    );
  }
  const agentCapabilities = record(payload.agentCapabilities);
  const mcpCapabilities = record(agentCapabilities.mcpCapabilities);
  const promptCapabilities = record(agentCapabilities.promptCapabilities);
  const sessionCapabilities = record(agentCapabilities.sessionCapabilities);
  const metaCapabilities = record(agentCapabilities._meta);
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
  private readonly inFlightIds = new Set<JsonRpcId>();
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
        if (this.inFlightIds.has(id)) {
          this.responseWatermarks.set(id, this.decodedMessages);
        }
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
        this.inFlightIds.clear();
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
    this.inFlightIds.add(id);
    if (options?.onResponseDecoded !== undefined) {
      this.responseHooks.set(id, options.onResponseDecoded);
    }
    try {
      const result = await this.peer.request(method, params, options);
      await this.awaitWatermark(id);
      return result;
    } catch (error) {
      await this.awaitWatermark(id);
      throw error;
    } finally {
      this.inFlightIds.delete(id);
      this.responseWatermarks.delete(id);
      this.responseHooks.delete(id);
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

  private async awaitWatermark(id: JsonRpcId): Promise<void> {
    const watermark = this.responseWatermarks.get(id);
    this.responseWatermarks.delete(id);
    if (watermark !== undefined) {
      await this.waitForDelivered(watermark);
    }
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
