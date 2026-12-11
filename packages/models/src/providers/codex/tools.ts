import {
  type HarnessPermissionResult,
  isHarnessQuestionTool,
} from "@foundry/core/agents";
import { asSchema } from "ai";
import { askQuestions, nativeQuestions } from "../harness/questions";
import { toolPermissionMeta } from "../harness/tool-meta";
import type { DriverRun, ReportTool } from "../harness/tool-report";
import type { AppServerConnection } from "./app-server";

export interface CodexRequestContext {
  activityId?: string;
  agentId: string;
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
  if (
    [
      "item/commandExecution/requestApproval",
      "item/fileChange/requestApproval",
      "item/permissions/requestApproval",
    ].includes(method)
  ) {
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
    const result = await run.permission({
      input: params,
      sessionId: run.sessionId,
      signal: run.signal,
      toolCallId,
      toolName,
    });
    const allowed =
      result.behavior === "allow" && result.updatedInput === undefined;
    if (result.behavior === "allow") {
      result.release?.();
    }
    if (!allowed) {
      await report({
        input: params,
        outcome: "refused",
        reason:
          result.behavior === "deny"
            ? result.message
            : "Native Codex tools cannot replace approved input.",
        toolCallId,
        toolName,
      });
    }
    connection.respond(id, approvalRpcResponse(method, params, allowed));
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
  const call = { input: params.arguments, toolCallId, toolName };
  await report({ ...call, outcome: "started" });
  if (!(await context.recordStep(call))) {
    connection.respond(
      id,
      toolResponse("Harness tool step limit exceeded", false)
    );
    return;
  }
  const tool =
    run.tools && Object.hasOwn(run.tools, toolName)
      ? run.tools[toolName]
      : undefined;
  const result: HarnessPermissionResult =
    tool && isHarnessQuestionTool(tool)
      ? { behavior: "allow" }
      : await run.permission({
          input: params.arguments,
          sessionId: run.sessionId,
          signal: run.signal,
          ...toolPermissionMeta(tool, {
            agentId: context.agentId,
            input: params.arguments,
            sessionId: run.sessionId,
            toolCallId,
          }),
          toolCallId,
          toolName,
        });
  if (result.behavior === "deny") {
    await report({ ...call, outcome: "refused", reason: result.message });
    connection.respond(id, toolResponse(result.message, false));
    return;
  }
  if (!tool?.execute) {
    result.release?.();
    connection.respond(id, toolResponse("Unknown host tool", false));
    return;
  }
  const executionSignal =
    result.signal === undefined
      ? run.signal
      : AbortSignal.any([run.signal, result.signal]);
  try {
    const input = result.updatedInput ?? params.arguments;
    const validated = await asSchema(tool.inputSchema).validate?.(input);
    if (validated && !validated.success) {
      throw new Error("Invalid host tool arguments");
    }
    executionSignal.throwIfAborted();
    const output = await tool.execute(
      validated?.success ? validated.value : input,
      {
        abortSignal: executionSignal,
        context: { activityId: context.activityId },
        messages: [],
        toolCallId,
      }
    );
    if (
      typeof output === "object" &&
      output !== null &&
      Symbol.asyncIterator in output
    ) {
      throw new Error("Streaming host tools are not supported by Codex.");
    }
    await report({ ...call, outcome: "ran" });
    connection.respond(
      id,
      toolResponse(
        typeof output === "string"
          ? output
          : (JSON.stringify(output) ?? "null"),
        true
      )
    );
  } catch {
    await report({ ...call, outcome: "failed", reason: "Host tool failed" });
    connection.respond(id, toolResponse("Host tool failed", false));
  } finally {
    result.release?.();
  }
}

function toolResponse(text: string, success: boolean) {
  return { contentItems: [{ text, type: "inputText" }], success };
}
