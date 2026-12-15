import type { HarnessPermissionResult } from "@foundry/core/agents";
import { asSchema } from "ai";
import { askQuestions, nativeQuestions } from "../harness/questions";
import { executeAuthorizedTool } from "../harness/tool-exec";
import type { DriverRun, ReportTool } from "../harness/tool-report";
import type { AppServerConnection } from "./app-server";
import { WRITE_TOOLS } from "./authorization";

export interface CodexRequestContext {
  activityId?: string;
  agentId: string;
  holdPermit: (
    toolCallId: string,
    permit: Pick<
      Extract<HarnessPermissionResult, { behavior: "allow" }>,
      "release" | "signal"
    >
  ) => boolean;
  onDeferredInterrupt: (toolCallId: string, message: string) => void;
  recordStep: (call: {
    input: unknown;
    toolCallId: string;
    toolName: string;
  }) => Promise<boolean>;
}

export async function dynamicTools(run: DriverRun) {
  const result: {
    name: string;
    description: string;
    inputSchema: unknown;
    type: "function";
  }[] = [];
  for (const [name, tool] of Object.entries(run.tools ?? {})) {
    if (!tool.execute) {
      throw new Error(`Codex host tool ${name} requires an execute function.`);
    }
    result.push({
      description:
        typeof tool.description === "string" ? tool.description : name,
      inputSchema: await asSchema(tool.inputSchema).jsonSchema,
      name,
      type: "function",
    });
  }
  return result;
}

function requestToolName(
  method: string,
  params: Record<string, unknown>
): string {
  if (method === "item/tool/call") {
    return String(params.tool);
  }
  if (method === "item/commandExecution/requestApproval") {
    return "Bash";
  }
  if (method === "item/fileChange/requestApproval") {
    return "Edit";
  }
  return method;
}

const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
]);

async function answerApprovalRequest(
  connection: AppServerConnection,
  method: string,
  params: Record<string, unknown>,
  id: string | number,
  run: DriverRun,
  report: ReportTool,
  context: CodexRequestContext
): Promise<void> {
  const toolCallId = String(params.itemId ?? id);
  const toolName = requestToolName(method, params);
  const withinLimit = await context.recordStep({
    input: params,
    toolCallId,
    toolName,
  });
  if (!withinLimit) {
    connection.respond(id, approvalRpcResponse(method, params, false));
    return;
  }
  if (
    method === "item/fileChange/requestApproval" &&
    run.profile.disallowedTools.some((tool) => WRITE_TOOLS.includes(tool))
  ) {
    await report({
      input: params,
      outcome: "denied",
      reason: "Denied by harness profile.",
      toolCallId,
      toolName,
    });
    connection.respond(id, approvalRpcResponse(method, params, false));
    return;
  }
  const result = await run.permission({
    input: params,
    sessionId: run.sessionId,
    signal: run.signal,
    toolCallId,
    toolName,
  });
  if (run.signal.aborted) {
    if (result.behavior === "allow") {
      result.release?.();
    }
    connection.respond(id, approvalRpcResponse(method, params, false));
    return;
  }
  if (result.behavior === "deny") {
    if (result.deferred === true && result.interrupt === true) {
      connection.respond(id, approvalRpcResponse(method, params, false));
      context.onDeferredInterrupt(toolCallId, result.message);
      return;
    }
    await report({
      input: params,
      outcome: "denied",
      reason: result.message,
      toolCallId,
      toolName,
    });
    connection.respond(id, approvalRpcResponse(method, params, false));
    return;
  }
  if (result.updatedInput !== undefined) {
    result.release?.();
    await report({
      input: params,
      outcome: "denied",
      reason: "Native Codex tools cannot replace approved input.",
      toolCallId,
      toolName,
    });
    connection.respond(id, approvalRpcResponse(method, params, false));
    return;
  }
  const held = context.holdPermit(toolCallId, result);
  connection.respond(id, approvalRpcResponse(method, params, held));
}

export async function answerRequest(
  connection: AppServerConnection,
  method: string,
  params: Record<string, unknown>,
  id: string | number,
  run: DriverRun,
  report: ReportTool,
  context: CodexRequestContext
) {
  if (method === "item/tool/call") {
    await callHostTool(connection, params, id, run, report, context);
    return;
  }
  if (APPROVAL_METHODS.has(method)) {
    await answerApprovalRequest(
      connection,
      method,
      params,
      id,
      run,
      report,
      context
    );
    return;
  }
  if (method === "item/tool/requestUserInput") {
    await answerUserQuestion(connection, params, id, run, report);
    return;
  }
  if (method === "mcpServer/elicitation/request") {
    connection.respond(id, { action: "decline", content: null });
    return;
  }
  connection.reject(id);
}

function approvalRpcResponse(
  method: string,
  params: Record<string, unknown>,
  allowed: boolean
): Record<string, unknown> {
  if (method === "item/permissions/requestApproval") {
    return {
      permissions: allowed ? params.permissions : {},
      scope: "turn",
    };
  }
  return { decision: allowed ? "accept" : "decline" };
}

async function answerUserQuestion(
  connection: AppServerConnection,
  params: Record<string, unknown>,
  id: string | number,
  run: DriverRun,
  report: ReportTool
) {
  const toolCallId = String(params.itemId ?? id);
  const call = { input: params, toolCallId, toolName: "requestUserInput" };
  await report({ ...call, outcome: "started" });
  try {
    const questions = nativeQuestions(params.questions, toolCallId, "codex");
    const result = await askQuestions(run, toolCallId, questions, run.signal);
    if (result.outcome === "declined") {
      await report({ ...call, outcome: "refused", reason: result.reason });
      connection.respondError(id, result.reason);
      return;
    }
    const answers: Record<string, { answers: string[] }> = {};
    for (const question of questions) {
      answers[question.id] = { answers: result.answers[question.id] ?? [] };
    }
    await report({ ...call, outcome: "ran" });
    connection.respond(id, { answers });
  } catch (error) {
    await report({
      ...call,
      outcome: "failed",
      reason: run.signal.aborted
        ? "Question canceled"
        : "Question request failed",
    });
    throw error;
  }
}

async function callHostTool(
  connection: AppServerConnection,
  params: Record<string, unknown>,
  id: string | number,
  run: DriverRun,
  report: ReportTool,
  context: CodexRequestContext
) {
  const toolName = String(params.tool);
  const toolCallId = String(params.callId ?? id);
  const result = await executeAuthorizedTool({
    activityId: context.activityId,
    agentId: context.agentId,
    input: params.arguments,
    onDeferredInterrupt: (message) =>
      context.onDeferredInterrupt(toolCallId, message),
    recordStep: context.recordStep,
    report,
    run,
    streamingUnsupportedMessage:
      "Streaming host tools are not supported by Codex.",
    toolCallId,
    toolName,
  });
  connection.respond(id, toolResponse(result.text, result.success));
}

function toolResponse(text: string, success: boolean) {
  return { contentItems: [{ text, type: "inputText" }], success };
}
