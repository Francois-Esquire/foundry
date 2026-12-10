import type { CliProcess } from "../harness/cli-process";
import {
  JsonRpcError,
  type JsonRpcIncoming,
  JsonRpcPeer,
  type JsonRpcWireCodec,
} from "../harness/json-rpc";
import { record } from "../harness/payload";

const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const PI_ERROR_CODE = -32_000;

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

  request(type: string, data: Record<string, unknown> = {}): Promise<unknown> {
    return this.peer
      .request(type, data, { timeoutMs: REQUEST_TIMEOUT_MS })
      .catch((error: unknown) => {
        if (error instanceof JsonRpcError) {
          throw new Error(
            `Pi command ${type} failed; diagnostics are withheld.`
          );
        }
        if (
          error instanceof Error &&
          error.message === `Pi request ${type} timed out.`
        ) {
          const timeoutError = new Error(`Pi command ${type} timed out.`);
          this.peer.close(timeoutError);
          throw timeoutError;
        }
        throw error;
      });
  }

  send(value: Record<string, unknown>): Promise<void> {
    this.peer.notify(String(value.type), value);
    return Promise.resolve();
  }

  close(): void {
    this.peer.close(new Error("Pi connection closed."));
  }
}
