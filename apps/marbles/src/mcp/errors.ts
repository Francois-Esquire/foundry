import { TaskError } from "@foundry/tasks";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  DaemonCommandError,
  type DaemonErrorCode,
  type ErrorCandidate,
} from "~/process/contract";
import { RemoteError } from "~/process/protocol";

export type ToolErrorCode = DaemonErrorCode;

const DAEMON_START_HINT = "Run `marbles start` in the workspace root.";

export class ToolRefusal extends Error {
  override readonly name = "ToolRefusal";
  readonly code: ToolErrorCode;
  readonly hint?: string;
  readonly candidates?: readonly ErrorCandidate[];

  constructor(
    code: ToolErrorCode,
    message: string,
    options?: {
      readonly candidates?: readonly ErrorCandidate[];
      readonly cause?: unknown;
      readonly hint?: string;
    }
  ) {
    super(
      message,
      options?.cause === undefined ? undefined : { cause: options.cause }
    );
    this.code = code;
    this.hint = options?.hint;
    this.candidates = options?.candidates;
  }
}

interface ToolError {
  readonly candidates?: readonly ErrorCandidate[];
  readonly code: string;
  readonly hint?: string;
  readonly message: string;
}

function withDetails(
  code: string,
  message: string,
  details?: {
    readonly candidates?: readonly ErrorCandidate[];
    readonly hint?: string;
  }
): ToolError {
  return {
    ...(details?.candidates === undefined
      ? {}
      : { candidates: [...details.candidates] }),
    code,
    ...(details?.hint === undefined ? {} : { hint: details.hint }),
    message,
  };
}

export function isHostingUnavailable(error: unknown): boolean {
  if (
    error instanceof ToolRefusal ||
    error instanceof DaemonCommandError ||
    error instanceof RemoteError
  ) {
    return error.code === "not_hosted" || error.code === "not_ready";
  }
  return false;
}

export function isNotFoundError(error: unknown): boolean {
  if (
    error instanceof ToolRefusal ||
    error instanceof DaemonCommandError ||
    error instanceof RemoteError
  ) {
    return error.code === "not_found";
  }
  return false;
}

function mismatchCodeOf(error: Error): "daemon_outdated" | "store_mismatch" {
  const { code } = error as { readonly code?: unknown };
  return code === "store_mismatch" ? "store_mismatch" : "daemon_outdated";
}

function toolError(error: unknown): ToolError {
  if (error instanceof ToolRefusal || error instanceof DaemonCommandError) {
    return withDetails(error.code, error.message, error);
  }
  if (error instanceof RemoteError) {
    return withDetails(error.code ?? "failed", error.message, error);
  }
  if (error instanceof TaskError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof Error) {
    if (error.name === "NoProcessError") {
      return withDetails("daemon_not_running", error.message, {
        hint: DAEMON_START_HINT,
      });
    }
    if (error.name === "ProcessMismatchError") {
      return { code: mismatchCodeOf(error), message: error.message };
    }
    if (error.name === "ProcessTimeoutError") {
      return { code: "not_ready", message: error.message };
    }
    return { code: "failed", message: error.message };
  }
  return { code: "failed", message: String(error) };
}

function refusedResult(error: unknown): CallToolResult {
  return {
    content: [
      { text: JSON.stringify({ error: toolError(error) }), type: "text" },
    ],
    isError: true,
  };
}

export async function answered(
  work: () => Promise<Record<string, unknown>>
): Promise<CallToolResult> {
  try {
    const structured = await work();
    return {
      content: [{ text: JSON.stringify(structured), type: "text" }],
      structuredContent: structured,
    };
  } catch (error) {
    return refusedResult(error);
  }
}
