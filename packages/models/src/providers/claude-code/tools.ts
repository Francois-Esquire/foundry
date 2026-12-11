import type {
  CanUseTool,
  HookCallback,
  Options,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type HarnessPermissionRequest,
  type HarnessPermissionResult,
  isHarnessQuestionTool,
} from "@foundry/core/agents";
import { isDeepEqualData } from "ai";
import type { ClaimedToolPermit } from "../harness/mcp-tool-server";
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

interface TrackedClaudePermit {
  readonly activityId?: string;
  claimed: boolean;
  readonly cleanup: () => void;
  readonly hasUpdatedInput: boolean;
  readonly hostName?: string;
  readonly inputSnapshot?: unknown;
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
          agentId,
          input: request.input,
          sessionId: request.sessionId,
          toolCallId: request.toolCallId,
        }),
        toolName: hostName ?? request.toolName,
      }),
    };
  };

  const activePermits = new Map<string, TrackedClaudePermit>();
  let releasedAll = false;

  const releasePermit = (toolCallId: string) => {
    const tracked = activePermits.get(toolCallId);
    if (!tracked) {
      return;
    }
    activePermits.delete(toolCallId);
    tracked.cleanup();
    tracked.permit.release?.();
  };

  const releaseAll = () => {
    releasedAll = true;
    for (const toolCallId of [...activePermits.keys()]) {
      releasePermit(toolCallId);
    }
  };
  const cleanup = () => {
    signal.removeEventListener("abort", releaseAll);
    releaseAll();
  };

  const storePermit = (
    toolCallId: string,
    permit: Extract<HarnessPermissionResult, { behavior: "allow" }>,
    detach: () => void,
    host?: {
      readonly hasUpdatedInput: boolean;
      readonly inputSnapshot: unknown;
      readonly name: string;
      readonly updatedInputSnapshot?: unknown;
    }
  ) => {
    const activityId = toolActivities.get(toolCallId);
    activePermits.set(toolCallId, {
      ...(activityId === undefined ? {} : { activityId }),
      claimed: false,
      cleanup: detach,
      hasUpdatedInput: host?.hasUpdatedInput ?? false,
      ...(host === undefined
        ? {}
        : {
            hostName: host.name,
            inputSnapshot: host.inputSnapshot,
            updatedInputSnapshot: host.updatedInputSnapshot,
          }),
      permit,
      toolCallId,
    });
  };

  const trackHostPermit = (
    toolCallId: string,
    permit: Extract<HarnessPermissionResult, { behavior: "allow" }>,
    hostName: string,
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
    storePermit(toolCallId, isolatedPermit, () => undefined, {
      hasUpdatedInput: updatedClone !== undefined,
      inputSnapshot: inputClone.value,
      name: hostName,
      updatedInputSnapshot: updatedClone?.value,
    });
    return true;
  };

  const trackPermit = (
    toolCallId: string,
    permit: Extract<HarnessPermissionResult, { behavior: "allow" }>,
    hostName?: string,
    requestSignal?: AbortSignal,
    rawInput?: unknown
  ): boolean => {
    if (releasedAll || signal.aborted || requestSignal?.aborted) {
      permit.release?.();
      return false;
    }
    releasePermit(toolCallId);
    if (hostName !== undefined) {
      return trackHostPermit(toolCallId, permit, hostName, rawInput);
    }
    if (permit.signal !== undefined) {
      if (permit.signal.aborted) {
        permit.release?.();
        onBuiltinPermitAbort?.();
        return false;
      }
      const onAbort = () => {
        releasePermit(toolCallId);
        onBuiltinPermitAbort?.();
      };
      permit.signal.addEventListener("abort", onAbort, { once: true });
      storePermit(toolCallId, permit, () =>
        permit.signal?.removeEventListener("abort", onAbort)
      );
      return true;
    }
    if (permit.release !== undefined) {
      storePermit(toolCallId, permit, () => undefined);
    }
    return true;
  };

  const claimPermit = (
    toolName: string,
    requestedToolCallId?: string,
    input?: unknown
  ): ClaimedToolPermit | undefined => {
    if (requestedToolCallId === undefined) {
      return undefined;
    }
    const matched = activePermits.get(requestedToolCallId);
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

  signal.addEventListener("abort", releaseAll, { once: true });

  const markDeferredInterrupt = (toolCallId?: string) => {
    deferredInterrupt = true;
    if (toolCallId !== undefined) {
      deferredToolCallIds.add(toolCallId);
    }
  };

  const preToolUse = async (
    rawToolName: string,
    call: ToolCall,
    hookOptions: unknown,
    mcpServer?: unknown
  ) => {
    const requestSignal = hookSignal(hookOptions, signal);
    const { hostName, result } = await permission(
      {
        activityId: toolActivities.get(call.toolCallId),
        input: call.input,
        sessionId: run.sessionId,
        signal: requestSignal,
        toolCallId: call.toolCallId,
        toolName: rawToolName,
      },
      mcpServer
    );
    if (result.behavior === "deny") {
      if (result.deferred === true && result.interrupt === true) {
        markDeferredInterrupt(call.toolCallId);
        return {
          continue: false,
          hookSpecificOutput: {
            hookEventName: "PreToolUse" as const,
            permissionDecision: "deny" as const,
            permissionDecisionReason: result.message,
          },
          stopReason: result.message,
        };
      }
      await report({ ...call, outcome: "denied", reason: result.message });
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse" as const,
          permissionDecision: "deny" as const,
          permissionDecisionReason: result.message,
        },
      };
    }
    if (
      !trackPermit(call.toolCallId, result, hostName, requestSignal, call.input)
    ) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse" as const,
          permissionDecision: "deny" as const,
          permissionDecisionReason: "Tool permit was revoked.",
        },
      };
    }
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse" as const,
        permissionDecision: "allow" as const,
        ...(result.updatedInput === undefined
          ? {}
          : { updatedInput: record(result.updatedInput) }),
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
    const normalizedName = normalizeToolName(toolName, mcpServer);
    const requestSignal = AbortSignal.any([signal, context.signal]);
    const { hostName, result } = await permission(
      {
        activityId: toolActivities.get(context.toolUseID),
        input,
        sessionId: run.sessionId,
        signal: requestSignal,
        suggestions: context.suggestions,
        title: context.title,
        toolCallId: context.toolUseID,
        toolName,
      },
      mcpServer
    );
    if (result.behavior === "deny") {
      if (result.deferred === true && result.interrupt === true) {
        markDeferredInterrupt(context.toolUseID);
        return {
          behavior: "deny",
          interrupt: true,
          message: result.message,
        };
      }
      await report({
        input,
        outcome: "denied",
        reason: result.message,
        toolCallId: context.toolUseID,
        toolName: normalizedName,
      });
      return {
        behavior: "deny",
        message: result.message,
      };
    }
    if (
      !trackPermit(context.toolUseID, result, hostName, requestSignal, input)
    ) {
      return {
        behavior: "deny",
        message: "Tool permit was revoked.",
      };
    }
    return {
      behavior: "allow",
      updatedInput: record(result.updatedInput ?? input),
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
