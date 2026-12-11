import type { StreamPart } from "@foundry/core/agents";
import { record } from "../harness/payload";
import type { DriverRun, ReportTool } from "../harness/tool-report";
import { executePiTool } from "./tools";

interface PiEventOptions {
  abortTurn(): void;
  agentId: string;
  close(): void;
  finish(error?: Error): void;
  nativeTools?: readonly string[];
  push(part: StreamPart): void;
  report: ReportTool;
  run: DriverRun;
  send(message: Record<string, unknown>): Promise<void>;
}

interface HeldNativeCall {
  readonly cleanup: () => void;
  readonly input: unknown;
  readonly release: () => void;
  readonly toolCallId: string;
  readonly toolName: string;
}

export function createPiEvents(options: PiEventOptions) {
  const nativeTools = new Set(options.nativeTools ?? []);
  let turns = 0;
  let messageIndex = 0;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let failed = false;
  let deferredInterrupt = false;
  let closed = false;
  let stopReason = "stop";
  const nativeCalls = new Map<string, HeldNativeCall>();

  const releaseNativeCall = (
    toolCallId: string
  ): HeldNativeCall | undefined => {
    const call = nativeCalls.get(toolCallId);
    if (!call) {
      return undefined;
    }
    nativeCalls.delete(toolCallId);
    call.cleanup();
    call.release();
    return call;
  };

  const releaseAll = () => {
    closed = true;
    for (const toolCallId of [...nativeCalls.keys()]) {
      releaseNativeCall(toolCallId);
    }
  };

  const triggerDeferredInterrupt = () => {
    deferredInterrupt = true;
    options.abortTurn();
  };

  const receiveTool = async (event: Record<string, unknown>) => {
    if (
      event.method !== "input" ||
      (event.title !== "foundry.execute" &&
        event.title !== "foundry.permission") ||
      typeof event.placeholder !== "string"
    ) {
      await options.send({
        canceled: true,
        id: event.id,
        type: "extension_ui_response",
      });
      return;
    }
    const request = record(JSON.parse(event.placeholder));
    if (
      typeof request.toolName !== "string" ||
      typeof request.toolCallId !== "string"
    ) {
      throw new Error("Invalid Pi host tool request.");
    }
    const call = {
      input: request.input,
      toolCallId: request.toolCallId,
      toolName: request.toolName,
    };
    const result =
      event.title === "foundry.permission"
        ? await nativePermission(call)
        : await executePiTool(
            options.run,
            options.report,
            call,
            options.agentId,
            triggerDeferredInterrupt
          );
    await options.send({
      id: event.id,
      type: "extension_ui_response",
      value: JSON.stringify(result),
    });
  };

  const nativePermission = async (call: {
    input: unknown;
    toolCallId: string;
    toolName: string;
  }) => {
    await options.report({ ...call, outcome: "started" });
    options.run.signal.throwIfAborted();
    if (!nativeTools.has(call.toolName)) {
      await options.report({
        ...call,
        outcome: "denied",
        reason: "Unknown Pi tool",
      });
      return { success: false, text: "Unknown Pi tool" };
    }
    const permission = await options.run.permission({
      ...call,
      sessionId: options.run.sessionId,
      signal: options.run.signal,
    });
    if (permission.behavior === "deny") {
      if (permission.deferred === true && permission.interrupt === true) {
        triggerDeferredInterrupt();
        return { success: false, text: permission.message };
      }
      await options.report({
        ...call,
        outcome: "denied",
        reason: permission.message,
      });
      return { success: false, text: permission.message };
    }
    if (closed || options.run.signal.aborted) {
      permission.release?.();
      return { success: false, text: "Host permission canceled" };
    }
    if (permission.updatedInput !== undefined) {
      permission.release?.();
      await options.report({
        ...call,
        outcome: "denied",
        reason: "Native Pi tools cannot replace approved input.",
      });
      return {
        success: false,
        text: "Use a host tool when approval changes the input.",
      };
    }
    if (permission.signal?.aborted) {
      permission.release?.();
      options.abortTurn();
      return { success: false, text: "Tool permit was revoked." };
    }
    releaseNativeCall(call.toolCallId);
    const onPermitAbort = () => {
      releaseNativeCall(call.toolCallId);
      options.abortTurn();
    };
    permission.signal?.addEventListener("abort", onPermitAbort, { once: true });
    nativeCalls.set(call.toolCallId, {
      ...call,
      cleanup: () =>
        permission.signal?.removeEventListener("abort", onPermitAbort),
      release: () => permission.release?.(),
    });
    return { success: true, text: "approved" };
  };

  const receiveText = (event: Record<string, unknown>) => {
    const update = record(event.assistantMessageEvent);
    const id = `${messageIndex}:${String(update.contentIndex ?? 0)}`;
    switch (update.type) {
      case "text_delta":
      case "thinking_delta":
        if (typeof update.delta === "string") {
          options.push({
            id,
            text: update.delta,
            type:
              update.type === "text_delta" ? "text-delta" : "reasoning-delta",
          });
        }
        break;
      case "text_end":
      case "thinking_end":
        options.push({
          id,
          type: update.type === "text_end" ? "text-end" : "reasoning-end",
        });
        break;
      default:
        break;
    }
  };

  const receiveMessage = (event: Record<string, unknown>) => {
    const message = record(event.message);
    if (message.role !== "assistant") {
      return;
    }
    const usage = record(message.usage);
    input += tokenCount(usage.input);
    output += tokenCount(usage.output);
    cacheRead += tokenCount(usage.cacheRead);
    cacheWrite += tokenCount(usage.cacheWrite);
    stopReason =
      typeof message.stopReason === "string" ? message.stopReason : "stop";
    failed = stopReason === "error";
  };

  const settle = (aborted: boolean) => {
    releaseAll();
    if (failed) {
      options.finish(
        new Error("Pi turn failed; raw provider diagnostics are withheld.")
      );
      return;
    }
    if (aborted || stopReason === "aborted") {
      if (!deferredInterrupt) {
        options.push({ reason: "Pi turn interrupted.", type: "abort" });
      }
    } else if (!deferredInterrupt) {
      options.push({
        finishReason: stopReason === "length" ? "length" : "stop",
        rawFinishReason: stopReason,
        totalUsage: {
          inputTokenDetails: {
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite,
            noCacheTokens: input,
          },
          inputTokens: input + cacheRead + cacheWrite,
          outputTokenDetails: {
            reasoningTokens: undefined,
            textTokens: output,
          },
          outputTokens: output,
          totalTokens: input + cacheRead + cacheWrite + output,
        },
        type: "finish",
      });
    }
    options.finish();
  };

  return {
    async receive(event: Record<string, unknown>) {
      switch (event.type) {
        case "extension_ui_request":
          await receiveTool(event);
          break;
        case "turn_start":
          turns += 1;
          if (turns > options.run.profile.maxSteps) {
            options.finish(new Error("Pi exceeded the harness turn limit."));
            options.close();
          }
          break;
        case "message_start":
          messageIndex += 1;
          break;
        case "message_update":
          receiveText(event);
          break;
        case "tool_execution_end": {
          const call = releaseNativeCall(String(event.toolCallId));
          if (call) {
            await options.report({
              input: call.input,
              outcome: event.isError ? "failed" : "ran",
              toolCallId: call.toolCallId,
              toolName: call.toolName,
            });
          }
          break;
        }
        case "message_end":
          receiveMessage(event);
          break;
        case "agent_settled":
          settle(event.aborted === true);
          break;
        default:
          break;
      }
    },
    releaseAll,
  };
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}
