import {
  type HarnessPermissionRequest,
  type HarnessPermissionResult,
  isHarnessQuestionTool,
} from "@foundry/core/agents";
import type {
  CanUseTool,
  ClaudeCodeSettings,
} from "ai-sdk-provider-claude-code";
import { record } from "../harness/payload";
import { answerClaudeQuestion } from "../harness/questions";
import { toolPermissionMeta } from "../harness/tool-meta";
import {
  type DriverRun,
  type ToolReport,
  toolReporter,
} from "../harness/tool-report";
import type { ClaudeActivities } from "./activities";

export type ReportClaudeTool = (
  report: Omit<ToolReport, "activityId">
) => Promise<void>;

type ToolCall = Pick<ToolReport, "input" | "toolCallId" | "toolName">;

const FOUNDRY_MCP_PREFIX = "mcp__foundry__";

export interface ClaudeToolsOptions {
  activities: ClaudeActivities;
  agentId: string;
  run: DriverRun;
  signal: AbortSignal;
}

export function createClaudeTools({
  activities,
  agentId,
  run,
  signal,
}: ClaudeToolsOptions) {
  const toolActivities = new Map<string, string>();
  const reporter = toolReporter(agentId, "claude-code", () => run);
  const report: ReportClaudeTool = (event) =>
    reporter.report({
      ...event,
      activityId: toolActivities.get(event.toolCallId),
    });

  const questionReplies = new Map<string, Promise<HarnessPermissionResult>>();
  const questionReply = (request: HarnessPermissionRequest) => {
    let reply = questionReplies.get(request.toolCallId);
    if (!reply) {
      reply = answerClaudeQuestion(
        {
          ...run,
          question: (question) =>
            run.question({
              ...question,
              activityId: toolActivities.get(request.toolCallId),
            }),
        },
        request.toolCallId,
        record(request.input),
        request.signal
      );
      questionReplies.set(request.toolCallId, reply);
    }
    return reply;
  };

  const askQuestion = async (
    request: HarnessPermissionRequest
  ): Promise<HarnessPermissionResult> => {
    const call = {
      input: request.input,
      toolCallId: request.toolCallId,
      toolName: request.toolName,
    };
    await report({ ...call, outcome: "started" });
    try {
      return await questionReply(request);
    } catch (error) {
      await report({
        ...call,
        outcome: "failed",
        reason: request.signal.aborted
          ? "Question canceled"
          : "Question request failed",
      });
      throw error;
    }
  };

  const permission = async (
    request: HarnessPermissionRequest
  ): Promise<HarnessPermissionResult> => {
    if (request.toolName === "AskUserQuestion") {
      return await askQuestion(request);
    }
    const hostName = foundryToolName(request.toolName, run.tools);
    const hostTool = hostName === undefined ? undefined : run.tools?.[hostName];
    if (hostTool && isHarnessQuestionTool(hostTool)) {
      return { behavior: "allow", updatedInput: request.input };
    }
    return await run.permission({
      ...request,
      ...toolPermissionMeta(hostTool, {
        agentId,
        input: request.input,
        sessionId: request.sessionId,
        toolCallId: request.toolCallId,
      }),
      toolName: hostName ?? request.toolName,
    });
  };

  const activePermits = new Map<string, () => void>();
  const trackPermit = (toolCallId: string, release?: () => void) => {
    if (release === undefined) {
      return;
    }
    activePermits.get(toolCallId)?.();
    activePermits.set(toolCallId, release);
  };
  const releasePermit = (toolCallId: string) => {
    const release = activePermits.get(toolCallId);
    if (release !== undefined) {
      activePermits.delete(toolCallId);
      release();
    }
  };
  const releaseAllPermits = () => {
    for (const release of activePermits.values()) {
      release();
    }
    activePermits.clear();
  };
  signal.addEventListener("abort", releaseAllPermits, { once: true });
  const cleanup = () => {
    signal.removeEventListener("abort", releaseAllPermits);
    releaseAllPermits();
  };

  const preToolUse = async (call: ToolCall, hookOptions: unknown) => {
    const result = await permission({
      activityId: toolActivities.get(call.toolCallId),
      input: call.input,
      sessionId: run.sessionId,
      signal: hookSignal(hookOptions, signal),
      toolCallId: call.toolCallId,
      toolName: call.toolName,
    });
    if (result.behavior === "deny") {
      await report({ ...call, outcome: "refused", reason: result.message });
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: result.message,
        },
      };
    }
    trackPermit(call.toolCallId, result.release);
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        ...(result.updatedInput === undefined
          ? {}
          : { updatedInput: result.updatedInput }),
      },
    };
  };

  const hook =
    (outcome: "started" | "ran" | "failed") =>
    async (...args: unknown[]) => {
      const data = record(args[0]);
      if (
        typeof data.agent_id === "string" &&
        typeof data.tool_use_id === "string"
      ) {
        toolActivities.set(data.tool_use_id, activities.id(data.agent_id));
      }
      if (outcome === "ran") {
        await activities.tool(data);
      }
      const call: ToolCall = {
        input: data.tool_input,
        toolCallId: String(data.tool_use_id ?? args[1] ?? "unknown"),
        toolName: String(data.tool_name ?? "unknown"),
      };
      await report({
        ...call,
        outcome,
        ...(outcome === "failed" ? { reason: "CLI tool failed" } : {}),
      });
      if (outcome !== "started") {
        releasePermit(call.toolCallId);
        return {};
      }
      return await preToolUse(call, args[2]);
    };

  const canUseTool: CanUseTool = async (toolName, input, context) => {
    if (context.agentID) {
      toolActivities.set(context.toolUseID, activities.id(context.agentID));
    }
    const result = await permission({
      activityId: toolActivities.get(context.toolUseID),
      input,
      sessionId: run.sessionId,
      signal: AbortSignal.any([signal, context.signal]),
      suggestions: context.suggestions,
      title: context.title,
      toolCallId: context.toolUseID,
      toolName,
    });
    if (result.behavior === "deny") {
      await report({
        input,
        outcome: "refused",
        reason: result.message,
        toolCallId: context.toolUseID,
        toolName,
      });
      return result;
    }
    trackPermit(context.toolUseID, result.release);
    return {
      behavior: "allow",
      updatedInput: record(result.updatedInput ?? input),
    };
  };

  const hooks: ClaudeCodeSettings["hooks"] = {
    PostToolUse: [{ hooks: [hook("ran")] }],
    PostToolUseFailure: [{ hooks: [hook("failed")] }],
    PreToolUse: [{ hooks: [hook("started")] }],
  };

  return { canUseTool, cleanup, hooks, report };
}

function hookSignal(value: unknown, parent: AbortSignal): AbortSignal {
  const { signal } = record(value);
  return signal instanceof AbortSignal
    ? AbortSignal.any([parent, signal])
    : parent;
}

function foundryToolName(
  toolName: string,
  tools: DriverRun["tools"]
): string | undefined {
  if (!(tools && toolName.startsWith(FOUNDRY_MCP_PREFIX))) {
    return undefined;
  }
  const localName = toolName.slice(FOUNDRY_MCP_PREFIX.length);
  return Object.hasOwn(tools, localName) ? localName : undefined;
}
