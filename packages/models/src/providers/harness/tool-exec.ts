import {
  type HarnessPermissionResult,
  isHarnessQuestionTool,
} from "@foundry/core/agents";
import { asSchema, type FlexibleSchema, type Tool } from "ai";
import { z } from "zod";
import { toolPermissionMeta } from "./tool-meta";
import type { DriverRun, ReportTool } from "./tool-report";

export interface ExecuteAuthorizedToolOptions {
  readonly activityId?: string;
  readonly agentId: string;
  readonly input: unknown;
  readonly onDeferredInterrupt?: (message: string) => void | Promise<void>;
  readonly preauthorized?: Extract<
    HarnessPermissionResult,
    { behavior: "allow" }
  >;
  readonly recordStep?: (call: {
    input: unknown;
    toolCallId: string;
    toolName: string;
  }) => Promise<boolean>;
  readonly report?: ReportTool;
  readonly run: DriverRun;
  readonly signal?: AbortSignal;
  readonly streamingUnsupportedMessage?: string;
  readonly toolCallId: string;
  readonly toolName: string;
}

export type ExecuteAuthorizedToolResult =
  | { readonly outcome: "ran"; readonly success: true; readonly text: string }
  | {
      readonly outcome: "denied";
      readonly success: false;
      readonly text: string;
    }
  | {
      readonly outcome: "deferred";
      readonly success: false;
      readonly text: string;
    }
  | {
      readonly outcome: "failed";
      readonly success: false;
      readonly text: string;
    }
  | {
      readonly outcome: "limit";
      readonly success: false;
      readonly text: string;
    };

export async function validateFlexibleSchema<OUTPUT>(
  schema: FlexibleSchema<OUTPUT>,
  value: unknown,
  errorMessage: string
): Promise<OUTPUT> {
  const resolved = asSchema(schema);
  if (!resolved.validate) {
    const json = (await resolved.jsonSchema) as Parameters<
      typeof z.fromJSONSchema
    >[0];
    const parsed = z.fromJSONSchema(json).safeParse(value);
    if (!parsed.success) {
      throw new Error(errorMessage);
    }
    return parsed.data as OUTPUT;
  }
  const validated = await resolved.validate(value);
  if (!validated.success) {
    throw new Error(errorMessage);
  }
  return validated.value;
}

async function validateToolInput(tool: Tool, input: unknown): Promise<unknown> {
  return await validateFlexibleSchema(
    tool.inputSchema as FlexibleSchema<unknown>,
    input,
    "Invalid host tool arguments"
  );
}

function composeSignals(
  ...signals: readonly (AbortSignal | undefined)[]
): AbortSignal {
  const active = signals.filter(
    (entry): entry is AbortSignal => entry !== undefined
  );
  if (active.length === 1 && active[0] !== undefined) {
    return active[0];
  }
  return AbortSignal.any(active);
}

async function resolveToolPermission(
  options: ExecuteAuthorizedToolOptions,
  tool: Tool
): Promise<HarnessPermissionResult> {
  if (options.preauthorized !== undefined) {
    return options.preauthorized;
  }
  if (isHarnessQuestionTool(tool)) {
    return { behavior: "allow" };
  }
  return await options.run.permission({
    ...(options.activityId === undefined
      ? {}
      : { activityId: options.activityId }),
    input: options.input,
    sessionId: options.run.sessionId,
    signal: composeSignals(options.run.signal, options.signal),
    ...toolPermissionMeta(tool, {
      agentId: options.agentId,
      input: options.input,
      sessionId: options.run.sessionId,
      toolCallId: options.toolCallId,
    }),
    toolCallId: options.toolCallId,
    toolName: options.toolName,
  });
}

function formatToolOutput(output: unknown): string {
  return typeof output === "string"
    ? output
    : (JSON.stringify(output) ?? "null");
}

export async function executeAuthorizedTool(
  options: ExecuteAuthorizedToolOptions
): Promise<ExecuteAuthorizedToolResult> {
  const {
    activityId,
    input,
    onDeferredInterrupt,
    preauthorized,
    recordStep,
    report,
    run,
    signal,
    streamingUnsupportedMessage,
    toolCallId,
    toolName,
  } = options;
  const call = {
    ...(activityId === undefined ? {} : { activityId }),
    input,
    toolCallId,
    toolName,
  };
  await report?.({ ...call, outcome: "started" });

  if (recordStep && !(await recordStep(call))) {
    preauthorized?.release?.();
    return {
      outcome: "limit",
      success: false,
      text: "Harness tool step limit exceeded",
    };
  }

  const tool =
    run.tools && Object.hasOwn(run.tools, toolName)
      ? run.tools[toolName]
      : undefined;

  if (!tool?.execute) {
    preauthorized?.release?.();
    await report?.({
      ...call,
      outcome: "failed",
      reason: "Unknown host tool",
    });
    return {
      outcome: "failed",
      success: false,
      text: "Unknown host tool",
    };
  }

  const permission = await resolveToolPermission(options, tool);

  if (permission.behavior === "deny") {
    if (permission.deferred === true && permission.interrupt === true) {
      await onDeferredInterrupt?.(permission.message);
      return {
        outcome: "deferred",
        success: false,
        text: permission.message,
      };
    }
    await report?.({
      ...call,
      outcome: "denied",
      reason: permission.message,
    });
    return {
      outcome: "denied",
      success: false,
      text: permission.message,
    };
  }

  const executionSignal = composeSignals(run.signal, signal, permission.signal);
  try {
    const validated = await validateToolInput(
      tool,
      permission.updatedInput ?? input
    );
    executionSignal.throwIfAborted();
    const output = await tool.execute(validated, {
      abortSignal: executionSignal,
      context: activityId === undefined ? {} : { activityId },
      messages: [],
      toolCallId,
    });
    if (
      typeof output === "object" &&
      output !== null &&
      Symbol.asyncIterator in output
    ) {
      throw new Error(
        streamingUnsupportedMessage ?? "Streaming host tools are not supported."
      );
    }
    await report?.({ ...call, outcome: "ran" });
    return {
      outcome: "ran",
      success: true,
      text: formatToolOutput(output),
    };
  } catch {
    await report?.({ ...call, outcome: "failed", reason: "Host tool failed" });
    return {
      outcome: "failed",
      success: false,
      text: "Host tool failed",
    };
  } finally {
    permission.release?.();
  }
}
