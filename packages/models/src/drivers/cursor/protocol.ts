import {
  JsonRpcError,
  type JsonRpcId,
  type JsonRpcIncoming,
  type JsonRpcWireCodec,
} from "../../providers/harness/json-rpc";
import { nonEmpty, record } from "../../providers/harness/payload";

export const CURSOR_SESSION_NOT_FOUND_CODE = -32_002;
export const CURSOR_METHOD_NOT_FOUND_CODE = -32_601;

const SESSION_EXPIRED_PATTERN =
  /agent[^.\n]*(?:not found|expired|does not exist)|session[^.\n]*(?:not found|expired|does not exist)|(?:no such|unknown) (?:agent|session)\b|agent_not_found/i;

export type CursorSettingSource =
  | "project"
  | "user"
  | "team"
  | "mdm"
  | "plugins"
  | "all";

export interface CursorModelSelection {
  readonly id: string;
  readonly maxMode?: boolean;
  readonly params?: readonly { readonly id: string; readonly value: string }[];
}

export interface CursorWorkerCustomTool {
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly name: string;
}

export interface CursorTokenUsage {
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens?: number;
  readonly totalTokens?: number;
}

export interface CursorSerializedError {
  readonly code?: string;
  readonly message: string;
  readonly name?: string;
  readonly status?: number;
}

export interface CursorRunResult {
  readonly durationMs?: number;
  readonly error?: CursorSerializedError;
  readonly id: string;
  readonly result?: string;
  readonly status: "finished" | "error" | "cancelled";
  readonly usage?: CursorTokenUsage;
}

export interface CursorToolCallPayload {
  readonly args?: Record<string, unknown>;
  readonly result?: {
    readonly error?: unknown;
    readonly status?: "success" | "error";
    readonly value?: unknown;
  };
  readonly type: string;
}

export type CursorInteractionUpdate =
  | {
      readonly text: string;
      readonly type: "text-delta";
    }
  | {
      readonly text: string;
      readonly type: "thinking-delta";
    }
  | {
      readonly thinkingDurationMs: number;
      readonly type: "thinking-completed";
    }
  | {
      readonly callId: string;
      readonly modelCallId?: string;
      readonly toolCall: CursorToolCallPayload;
      readonly type: "tool-call-started";
    }
  | {
      readonly callId: string;
      readonly modelCallId?: string;
      readonly toolCall: CursorToolCallPayload;
      readonly type: "tool-call-completed";
    }
  | {
      readonly callId: string;
      readonly modelCallId?: string;
      readonly toolCall: CursorToolCallPayload;
      readonly type: "partial-tool-call";
    }
  | {
      readonly type: "turn-ended";
      readonly usage?: CursorTokenUsage;
    }
  | {
      readonly modelCallId: string;
      readonly type: "model-call-completed";
      readonly usage: CursorTokenUsage;
    }
  | {
      readonly type: string;
      readonly [key: string]: unknown;
    };

export interface CursorWorkerOpenParams {
  readonly agentId?: string;
  readonly apiKey?: string;
  readonly autoReview: boolean;
  readonly customTools?: readonly CursorWorkerCustomTool[];
  readonly cwd: string;
  readonly disallowedTools?: readonly string[];
  readonly instructions?: string;
  readonly model: CursorModelSelection;
  readonly operation: "create" | "resume";
  readonly sandboxOptions: { readonly enabled: boolean };
  readonly settingSources: readonly CursorSettingSource[];
  readonly stateRoot?: string;
  readonly tools?: readonly string[];
}

export interface CursorWorkerOpenResult {
  readonly agentId: string;
  readonly sessionId: string;
}

export interface CursorWorkerSendParams {
  readonly customTools?: readonly CursorWorkerCustomTool[];
  readonly message: string;
  readonly model?: CursorModelSelection;
  readonly sendId?: string;
  readonly sessionId: string;
}

export interface CursorWorkerSendResult {
  readonly agentId: string;
  readonly runId: string;
  readonly sendId: string;
}

export interface CursorWorkerSteerParams {
  readonly sendId: string;
  readonly text: string;
}

export interface CursorWorkerCancelParams {
  readonly sendId: string;
}

export interface CursorWorkerTextGenerateParams {
  readonly apiKey?: string;
  readonly cwd: string;
  readonly model: CursorModelSelection;
  readonly prompt: string;
  readonly sandboxEnabled?: boolean;
  readonly stateRoot: string;
  readonly system?: string;
}

export interface CursorWorkerToolCallParams {
  readonly args: Record<string, unknown>;
  readonly callId: string;
  readonly sessionId?: string;
  readonly toolName: string;
}

export interface CursorWorkerToolCallResult {
  readonly isError: boolean;
  readonly text: string;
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

export function createCursorWorkerCodec(): JsonRpcWireCodec {
  let nextNumericId = 1;
  return {
    decode(message): JsonRpcIncoming {
      if (message.jsonrpc !== "2.0") {
        throw new Error("Expected JSON-RPC 2.0 frame.");
      }
      if (typeof message.method === "string") {
        const id = isRpcId(message.id) ? message.id : undefined;
        return {
          ...(id === undefined ? {} : { id }),
          kind: "message",
          method: message.method,
          params: record(message.params),
        };
      }
      if (isRpcId(message.id)) {
        return decodeStrictResponse(message.id, message);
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
  };
}

export function isCursorSessionExpiredError(error: unknown): boolean {
  if (error instanceof JsonRpcError) {
    if (error.code === CURSOR_SESSION_NOT_FOUND_CODE) {
      return true;
    }
    if (SESSION_EXPIRED_PATTERN.test(error.message)) {
      return true;
    }
    const data = record(error.data);
    if (
      data.code === "agent_not_found" ||
      data.name === "AgentNotFoundError" ||
      (typeof data.message === "string" &&
        SESSION_EXPIRED_PATTERN.test(data.message))
    ) {
      return true;
    }
  }
  if (error instanceof Error) {
    const code = nonEmpty(Reflect.get(error, "code"));
    if (code === "agent_not_found" || error.name === "AgentNotFoundError") {
      return true;
    }
    return SESSION_EXPIRED_PATTERN.test(error.message);
  }
  return false;
}
