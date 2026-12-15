import type { CliProcess } from "../harness/cli-process";
import {
  JsonRpcError,
  JsonRpcPeer,
  type JsonRpcRequestOptions,
} from "../harness/json-rpc";

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const UNSUPPORTED_METHOD_CODE = -32_601;
const SERVER_ERROR_CODE = -32_000;
const THREAD_NOT_FOUND_PATTERN =
  /no rollout found\b|thread not found\b|thread\b.*\b(?:not found|does not exist|no longer exists)/i;

export class CodexThreadNotFoundError extends Error {
  constructor() {
    super("Codex thread not found.");
    this.name = "CodexThreadNotFoundError";
  }
}

export class AppServerConnection {
  private readonly peer: JsonRpcPeer;

  constructor(
    child: CliProcess,
    signal: AbortSignal,
    receive: (
      method: string,
      params: Record<string, unknown>,
      id?: string | number
    ) => Promise<void>,
    onClose: (error: Error) => void = () => undefined
  ) {
    this.peer = new JsonRpcPeer(child, {
      label: "Codex app-server",
      maxLineBytes: MAX_FRAME_BYTES,
      onClose,
      onMessage: receive,
      receiveErrorMessage: "Codex host request failed.",
      signal,
    });
  }

  get settled(): Promise<void> {
    return this.peer.settled;
  }

  request(
    method: string,
    params: unknown,
    options?: JsonRpcRequestOptions
  ): Promise<unknown> {
    return this.peer
      .request(method, params, options)
      .catch((error: unknown) => {
        if (error instanceof JsonRpcError) {
          if (
            method === "thread/resume" &&
            THREAD_NOT_FOUND_PATTERN.test(error.message)
          ) {
            throw new CodexThreadNotFoundError();
          }
          throw new Error("Codex app-server rejected a request.");
        }
        throw error;
      });
  }

  notify(method: string, params?: unknown): void {
    this.peer.notify(method, params).catch(() => undefined);
  }

  respond(id: string | number, result: unknown): void {
    this.peer.respond(id, result).catch(() => undefined);
  }

  reject(id: string | number): void {
    this.peer
      .respondError(id, {
        code: UNSUPPORTED_METHOD_CODE,
        message: "Unsupported host request",
      })
      .catch(() => undefined);
  }

  respondError(id: string | number, message: string): void {
    this.peer
      .respondError(id, { code: SERVER_ERROR_CODE, message })
      .catch(() => undefined);
  }

  close(error = new Error("Codex connection closed.")): void {
    this.peer.close(error);
  }
}
