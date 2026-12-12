import type { CliProcess } from "../harness/cli-process";
import {
  JsonRpcError,
  type JsonRpcIncoming,
  JsonRpcPeer,
  JsonRpcTimeoutError,
  type JsonRpcWireCodec,
} from "../harness/json-rpc";
import { record } from "../harness/payload";

const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const PI_ERROR_CODE = -32_000;
const PI_SESSION_EXPIRED_PATTERN =
  /no project session found|no session found matching|session(?:\s+file)?\b.*(?:not found|does not exist|\benoent\b)|(?:enoent\b.*session|missing\s+session(?:\s+file)?)/i;
const PI_SESSION_ID_MENTION_PATTERN =
  /(?:no project session found with id|no session found matching)\s*:?\s*["'`]?([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)["'`]?/i;

export function isPiSessionExpiredMessage(
  message: string,
  resumedSessionId?: string
): boolean {
  if (message.length === 0 || !PI_SESSION_EXPIRED_PATTERN.test(message)) {
    return false;
  }
  if (resumedSessionId === undefined) {
    return true;
  }
  const mentioned = PI_SESSION_ID_MENTION_PATTERN.exec(message)?.[1];
  return mentioned === undefined || mentioned === resumedSessionId;
}

export class PiSessionExpiredError extends Error {
  constructor() {
    super("Pi session expired.");
    this.name = "PiSessionExpiredError";
  }
}

export class PiRpcCommandError extends Error {
  constructor(type: string) {
    super(`Pi command ${type} failed; diagnostics are withheld.`);
    this.name = "PiRpcCommandError";
  }
}

export class PiRpcTimeoutError extends Error {
  constructor(type: string) {
    super(`Pi command ${type} timed out.`);
    this.name = "PiRpcTimeoutError";
  }
}

function createPiCodec(): JsonRpcWireCodec {
  return {
    decode(message): JsonRpcIncoming {
      if (typeof message.type !== "string") {
        throw new Error("Invalid Pi record.");
      }
      if (message.type === "response") {
        const id = String(message.id);
        if (message.success === true) {
          return { id, kind: "response", result: message.data };
        }
        return {
          error: {
            code: PI_ERROR_CODE,
            ...(message.data === undefined ? {} : { data: message.data }),
            message:
              typeof message.error === "string"
                ? message.error
                : "Pi command failed.",
          },
          id,
          kind: "response",
        };
      }
      return { kind: "message", method: message.type, params: message };
    },
    encodeError(id, error) {
      return { error: error.message, id, success: false, type: "response" };
    },
    encodeNotification(method, params) {
      return { ...record(params), type: method };
    },
    encodeRequest(id, method, params) {
      return { ...record(params), id, type: method };
    },
    encodeResponse(id, result) {
      return { data: result, id, success: true, type: "response" };
    },
    nextId() {
      return crypto.randomUUID();
    },
  };
}

export class PiRpc {
  private readonly peer: JsonRpcPeer;

  constructor(
    child: CliProcess,
    signal: AbortSignal,
    receive: (event: Record<string, unknown>) => Promise<void>,
    onClose: (error: Error) => void
  ) {
    this.peer = new JsonRpcPeer(child, {
      codec: createPiCodec(),
      invalidLineMessage: "Pi returned an invalid protocol record.",
      label: "Pi",
      maxLineBytes: MAX_RECORD_BYTES,
      onClose,
      onMessage: (_method, params) => receive(params),
      receiveErrorMessage: "Pi event handling failed.",
      signal,
    });
  }

  get settled(): Promise<void> {
    return this.peer.settled;
  }

  get stderrTail(): string {
    return this.peer.stderrTail;
  }

  request(
    type: string,
    data: Record<string, unknown> = {},
    options?: { readonly resumedSessionId?: string }
  ): Promise<unknown> {
    return this.peer
      .request(type, data, { timeoutMs: REQUEST_TIMEOUT_MS })
      .catch((error: unknown) => {
        if (error instanceof JsonRpcError) {
          if (
            type === "get_state" &&
            options?.resumedSessionId !== undefined &&
            isPiSessionExpiredMessage(error.message, options.resumedSessionId)
          ) {
            throw new PiSessionExpiredError();
          }
          throw new PiRpcCommandError(type);
        }
        if (error instanceof JsonRpcTimeoutError) {
          const timeoutError = new PiRpcTimeoutError(type);
          this.peer.close(timeoutError);
          throw timeoutError;
        }
        throw error;
      });
  }

  send(value: Record<string, unknown>): Promise<void> {
    return this.peer.notify(String(value.type), value);
  }

  close(): void {
    this.peer.close(new Error("Pi connection closed."));
  }
}
