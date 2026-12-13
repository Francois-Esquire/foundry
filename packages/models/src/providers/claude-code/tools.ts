import type {
  CanUseTool,
  HookCallback,
  Options,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type HarnessPermissionRequest,
  type HarnessPermissionResult,
  isHarnessQuestionTool,
  toolPermissionMeta,
} from "@foundry/core/agents";
import { isDeepEqualData } from "ai";
import type { ClaimedToolPermit } from "../harness/mcp-tool-server";
import { record } from "../harness/payload";
import { createPermitScope } from "../harness/permit-scope";
import { answerClaudeQuestion } from "../harness/questions";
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

interface TrackedClaudePermit {
  readonly activityId?: string;
  claimed: boolean;
  readonly hasUpdatedInput: boolean;
  readonly hostName: string;
  readonly inputSnapshot: unknown;
  readonly permit: Extract<HarnessPermissionResult, { behavior: "allow" }>;
  readonly toolCallId: string;
  readonly updatedInputSnapshot?: unknown;
}

export interface ClaudeToolsOptions {
  activities: ClaudeActivities;
  agentId: string;
  onBuiltinPermitAbort?: () => void;
  run: DriverRun;
  signal: AbortSignal;
}

export function createClaudeTools({
  activities,
  agentId,
  onBuiltinPermitAbort,
  run,
  signal,
}: ClaudeToolsOptions) {
  const toolActivities = new Map<string, string>();
  const deferredToolCallIds = new Set<string>();
  let deferredInterrupt = false;
  const reporter = toolReporter(agentId, "claude-code", () => run);
  const report: ReportClaudeTool = (event) =>
    reporter.report({
      ...event,
      activityId: toolActivities.get(event.toolCallId),
    });

  const normalizeToolName = (rawName: string, mcpServer?: unknown): string =>
    foundryToolName(rawName, run.tools, mcpServer) ?? rawName;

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
    request: HarnessPermissionRequest,
    mcpServer?: unknown
  ): Promise<{
    readonly hostName?: string;
    readonly result: HarnessPermissionResult;
  }> => {
    if (request.toolName === "AskUserQuestion") {
      return { result: await askQuestion(request) };
    }
    const hostName = foundryToolName(request.toolName, run.tools, mcpServer);
    const hostTool = hostName === undefined ? undefined : run.tools?.[hostName];
    if (hostTool && isHarnessQuestionTool(hostTool)) {
      return {
        hostName,
        result: { behavior: "allow", updatedInput: request.input },
      };
    }
    return {
      ...(hostName === undefined ? {} : { hostName }),
      result: await run.permission({
        ...request,
        ...toolPermissionMeta(hostTool, {
          ...(run.agentGeneration === undefined
            ? {}
            : { agentGeneration: run.agentGeneration }),
          agentId,
          input: request.input,
          sessionId: request.sessionId,
          toolCallId: request.toolCallId,
        }),
        toolName: hostName ?? request.toolName,
      }),
    };
  };

  const permits = createPermitScope<TrackedClaudePermit | undefined>({
    disposeOnAbort: true,
    signal,
  });

  const releasePermit = (toolCallId: string) => {
    permits.release(toolCallId);
  };

  const cleanup = () => {
    permits.dispose();
  };

  const trackHostPermit = (
    toolCallId: string,
    permit: Extract<HarnessPermissionResult, { behavior: "allow" }>,
    hostName: string,
    requestSignal?: AbortSignal,
    rawInput?: unknown
  ): boolean => {
    const inputClone = cloneSnapshot(rawInput ?? {});
    const updatedClone =
      permit.updatedInput === undefined
        ? undefined
        : cloneSnapshot(permit.updatedInput);
    if (!(inputClone.ok && (updatedClone === undefined || updatedClone.ok))) {
      permit.release?.();
      return false;
    }
    const isolatedPermit =
      updatedClone === undefined
        ? permit
        : { ...permit, updatedInput: updatedClone.value };
    const activityId = toolActivities.get(toolCallId);
    return permits.hold(toolCallId, isolatedPermit, {
      meta: {
        ...(activityId === undefined ? {} : { activityId }),
        claimed: false,
        hasUpdatedInput: updatedClone !== undefined,
        hostName,
        inputSnapshot: inputClone.value,
        permit: isolatedPermit,
        toolCallId,
        updatedInputSnapshot: updatedClone?.value,
      },
      ...(requestSignal === undefined ? {} : { signal: requestSignal }),
    });
  };

  const trackPermit = (
    toolCallId: string,
    permit: Extract<HarnessPermissionResult, { behavior: "allow" }>,
    hostName?: string,
    requestSignal?: AbortSignal,
    rawInput?: unknown
  ): boolean => {
    if (permits.closed || signal.aborted || requestSignal?.aborted) {
      permit.release?.();
      return false;
    }
    permits.release(toolCallId);
    if (hostName !== undefined) {
      return trackHostPermit(
        toolCallId,
        permit,
        hostName,
        requestSignal,
        rawInput
      );
    }
    return permits.hold(toolCallId, permit, {
      ...(onBuiltinPermitAbort === undefined
        ? {}
        : {
            onAbort: onBuiltinPermitAbort,
            onAlreadyAborted: onBuiltinPermitAbort,
          }),
      ...(requestSignal === undefined ? {} : { signal: requestSignal }),
    });
  };

  const claimPermit = (
    toolName: string,
    requestedToolCallId?: string,
    input?: unknown
  ): ClaimedToolPermit | undefined => {
    if (requestedToolCallId === undefined) {
      return undefined;
    }
    const matched = permits.get(requestedToolCallId);
    if (!matched || matched.claimed) {
      return undefined;
    }
    const normalizedInput = input ?? {};
    const inputMatches =
      isDeepEqualData(matched.inputSnapshot, normalizedInput) ||
      (matched.hasUpdatedInput &&
        isDeepEqualData(matched.updatedInputSnapshot, normalizedInput));
    if (matched.hostName !== toolName || !inputMatches) {
      releasePermit(requestedToolCallId);
      return {
        ...(matched.activityId === undefined
          ? {}
          : { activityId: matched.activityId }),
        permit: {
          behavior: "deny",
          message: "MCP tool arguments did not match the authorized permit.",
        },
        toolCallId: matched.toolCallId,
      };
    }
    matched.claimed = true;
    const { toolCallId } = matched;
    return {
      ...(matched.activityId === undefined
        ? {}
        : { activityId: matched.activityId }),
      permit: {
        ...matched.permit,
        ...(matched.hasUpdatedInput
          ? { updatedInput: structuredClone(matched.updatedInputSnapshot) }
          : {}),
        release: () => releasePermit(toolCallId),
      },
      toolCallId,
    };
  };

  const markDeferredInterrupt = (toolCallId?: string) => {
    deferredInterrupt = true;
    if (toolCallId !== undefined) {
      deferredToolCallIds.add(toolCallId);
    }
  };

  type PermissionOutcome =
    | { readonly decision: "allow"; readonly updatedInput?: unknown }
    | {
        readonly decision: "deny";
        readonly deferred?: boolean;
        readonly reason: string;
      };

  const evaluatePermission = async (
    request: HarnessPermissionRequest,
    normalizedCall: ToolCall,
    mcpServer?: unknown
  ): Promise<PermissionOutcome> => {
    const { hostName, result } = await permission(request, mcpServer);
    if (result.behavior === "deny") {
      if (result.deferred === true && result.interrupt === true) {
        markDeferredInterrupt(request.toolCallId);
        return { decision: "deny", deferred: true, reason: result.message };
      }
      await report({
        ...normalizedCall,
        outcome: "denied",
        reason: result.message,
      });
      return { decision: "deny", reason: result.message };
    }
    if (
      !trackPermit(
        request.toolCallId,
        result,
        hostName,
        request.signal,
        request.input
      )
    ) {
      const reason = "Tool permit was revoked.";
      await report({ ...normalizedCall, outcome: "denied", reason });
      return { decision: "deny", reason };
    }
    return { decision: "allow", updatedInput: result.updatedInput };
  };

  const preToolUse = async (
    rawToolName: string,
    call: ToolCall,
    hookOptions: unknown,
    mcpServer?: unknown
  ) => {
    const outcome = await evaluatePermission(
      {
        activityId: toolActivities.get(call.toolCallId),
        input: call.input,
        sessionId: run.sessionId,
        signal: hookSignal(hookOptions, signal),
        toolCallId: call.toolCallId,
        toolName: rawToolName,
      },
      call,
      mcpServer
    );
    if (outcome.decision === "deny") {
      return {
        ...(outcome.deferred
          ? { continue: false, stopReason: outcome.reason }
          : {}),
        hookSpecificOutput: {
          hookEventName: "PreToolUse" as const,
          permissionDecision: "deny" as const,
          permissionDecisionReason: outcome.reason,
        },
      };
    }
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse" as const,
        permissionDecision: "allow" as const,
        ...(outcome.updatedInput === undefined
          ? {}
          : { updatedInput: record(outcome.updatedInput) }),
      },
    };
  };

  const hook =
    (outcome: "started" | "ran" | "failed"): HookCallback =>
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
      const rawToolName = String(data.tool_name ?? "unknown");
      const call: ToolCall = {
        input: data.tool_input,
        toolCallId: String(data.tool_use_id ?? args[1] ?? "unknown"),
        toolName: normalizeToolName(rawToolName, data.mcp_server),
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
      return await preToolUse(rawToolName, call, args[2], data.mcp_server);
    };

  const canUseTool: CanUseTool = async (toolName, input, context) => {
    if (context.agentID) {
      toolActivities.set(context.toolUseID, activities.id(context.agentID));
    }
    const { mcpServer } = context as { mcpServer?: unknown };
    const outcome = await evaluatePermission(
      {
        activityId: toolActivities.get(context.toolUseID),
        input,
        sessionId: run.sessionId,
        signal: AbortSignal.any([signal, context.signal]),
        suggestions: context.suggestions,
        title: context.title,
        toolCallId: context.toolUseID,
        toolName,
      },
      {
        input,
        toolCallId: context.toolUseID,
        toolName: normalizeToolName(toolName, mcpServer),
      },
      mcpServer
    );
    if (outcome.decision === "deny") {
      return {
        behavior: "deny",
        ...(outcome.deferred ? { interrupt: true } : {}),
        message: outcome.reason,
      };
    }
    return {
      behavior: "allow",
      updatedInput: record(outcome.updatedInput ?? input),
    };
  };

  const hooks: Options["hooks"] = {
    PostToolUse: [{ hooks: [hook("ran")] }],
    PostToolUseFailure: [{ hooks: [hook("failed")] }],
    PreToolUse: [{ hooks: [hook("started")] }],
  };

  return {
    canUseTool,
    claimPermit,
    cleanup,
    hooks,
    isDeferredInterrupt: () => deferredInterrupt,
    isDeferredToolCall: (toolCallId: string) =>
      deferredToolCallIds.has(toolCallId),
    markDeferredInterrupt,
    normalizeToolName,
    report,
  };
}

function hookSignal(value: unknown, parent: AbortSignal): AbortSignal {
  const { signal } = record(value);
  return signal instanceof AbortSignal
    ? AbortSignal.any([parent, signal])
    : parent;
}

function cloneSnapshot(
  value: unknown
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: structuredClone(value) };
  } catch {
    return { ok: false };
  }
}

function isTrustedFoundryMcpServer(mcpServer: unknown): boolean {
  const provenance = record(mcpServer);
  return provenance.source === "sdk" && provenance.name === "foundry";
}

function foundryToolName(
  toolName: string,
  tools: DriverRun["tools"],
  mcpServer?: unknown
): string | undefined {
  if (
    !(
      tools &&
      toolName.startsWith(FOUNDRY_MCP_PREFIX) &&
      isTrustedFoundryMcpServer(mcpServer)
    )
  ) {
    return undefined;
  }
  const localName = toolName.slice(FOUNDRY_MCP_PREFIX.length);
  return Object.hasOwn(tools, localName) ? localName : undefined;
}
