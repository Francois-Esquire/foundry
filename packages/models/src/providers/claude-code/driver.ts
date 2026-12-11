import type { LanguageModelV4 } from "@ai-sdk/provider";
import {
  type HarnessPermissionProfile,
  type HarnessTurnDriver,
  type RuntimeMode,
  resolveRuntimeMode,
} from "@foundry/core/agents";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  ClaudeCodeQueryController,
  ClaudeCodeSettings,
  MessageInjector,
} from "ai-sdk-provider-claude-code";
import { createMcpToolServer } from "../harness/mcp-tool-server";
import { inputText } from "../harness/payload";
import { type ClaudeActivities, createClaudeActivities } from "./activities";
import { claudeActivityHooks, claudeMessages, consume } from "./events";
import { createClaudeTools } from "./tools";

const CLAUDE_CODE_SUPPORTED_RUNTIME_MODES: readonly RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

export interface ClaudeCodeDriverOptions {
  agentId: string;
  createModel?: (
    modelId: string,
    settings: ClaudeCodeSettings
  ) => LanguageModelV4;
  cwd: string;
  modelId: string;
  settings?: ClaudeCodeSettings;
  spawnClaudeCodeProcess: NonNullable<
    ClaudeCodeSettings["spawnClaudeCodeProcess"]
  >;
}

function claudePermissionSettings(
  profile: HarnessPermissionProfile
): Pick<
  ClaudeCodeSettings,
  "allowDangerouslySkipPermissions" | "permissionMode"
> {
  if (profile.runtimeMode === undefined) {
    return {
      permissionMode:
        profile.unresolved === "ask" && profile.mode === "attended"
          ? "default"
          : "dontAsk",
    };
  }
  const mode = resolveRuntimeMode({
    requested: profile.runtimeMode,
    supported: CLAUDE_CODE_SUPPORTED_RUNTIME_MODES,
  });
  switch (mode) {
    case "approval-required":
      return {
        permissionMode: profile.unresolved === "deny" ? "dontAsk" : "default",
      };
    case "auto-accept-edits":
      return { permissionMode: "acceptEdits" };
    case "auto":
      return { permissionMode: "auto" };
    case "full-access":
      return {
        allowDangerouslySkipPermissions: true,
        permissionMode: "bypassPermissions",
      };
    default:
      throw new RangeError(
        `Unknown Claude Code runtime mode "${String(mode)}".`
      );
  }
}

export function createClaudeCodeDriver(
  options: ClaudeCodeDriverOptions
): HarnessTurnDriver {
  let controller: ClaudeCodeQueryController | undefined;
  let injector: MessageInjector | undefined;
  let active: AbortController | undefined;
  let activities: ClaudeActivities | undefined;
  let activitiesSessionId: string | undefined;
  return {
    capabilities: {
      deferredApprovals: true,
      interruption: true,
      nativeAutoReview: true,
      nativeCodingTools: true,
      nativeQuestions: true,
      resume: true,
      steering: true,
      structuredOutput: true,
      supportedRuntimeModes: CLAUDE_CODE_SUPPORTED_RUNTIME_MODES,
    },
    async close() {
      active?.abort();
      await activities?.close();
    },
    id: "claude-code",
    async interrupt() {
      active?.abort();
      await controller?.interrupt();
    },
    async run(run) {
      if (active) {
        throw new Error("Claude Code driver already has an active turn.");
      }
      const abort = new AbortController();
      active = abort;
      const forwardAbort = () => abort.abort(run.signal.reason);
      if (run.signal.aborted) {
        forwardAbort();
      }
      run.signal.addEventListener("abort", forwardAbort, { once: true });
      if (activities === undefined || activitiesSessionId !== run.sessionId) {
        activities = createClaudeActivities(run);
        activitiesSessionId = run.sessionId;
      } else {
        activities.setRun(run);
      }
      const runActivities = activities;
      const tools = createClaudeTools({
        activities: runActivities,
        agentId: options.agentId,
        onBuiltinPermitAbort: () => {
          controller?.interrupt().catch(() => undefined);
        },
        run,
        signal: abort.signal,
      });
      let mcpServer: ReturnType<typeof createMcpToolServer> | undefined;
      const finish = async () => {
        tools.cleanup();
        await mcpServer?.close().catch(() => undefined);
        await runActivities.endTurn();
        run.signal.removeEventListener("abort", forwardAbort);
        active = undefined;
        controller = undefined;
        injector = undefined;
      };
      try {
        abort.signal.throwIfAborted();
        const permissionSettings = claudePermissionSettings(run.profile);
        mcpServer = run.tools
          ? createMcpToolServer({
              agentId: options.agentId,
              claimPermit: tools.claimPermit,
              onDeferredInterrupt: () => {
                tools.markDeferredInterrupt();
                controller?.interrupt().catch(() => undefined);
              },
              report: tools.report,
              run: { ...run, signal: abort.signal },
              serverName: "foundry",
              streamingUnsupportedMessage:
                "Streaming host tools are not supported by Claude Code.",
            })
          : undefined;
        const settings: ClaudeCodeSettings = {
          ...options.settings,
          allowedTools: [...run.profile.allowedTools],
          canUseTool: tools.canUseTool,
          continue: false,
          cwd: options.cwd,
          disallowedTools: [...run.profile.disallowedTools],
          hooks: { ...tools.hooks, ...claudeActivityHooks(runActivities) },
          logger: false,
          maxTurns: run.profile.maxSteps,
          onQueryControllerCreated: (value) => {
            controller = value;
          },
          onSdkMessage: claudeMessages(run, runActivities, tools.report, {
            isDeferredToolCall: tools.isDeferredToolCall,
            normalizeToolName: tools.normalizeToolName,
          }),
          onStreamStart: (value) => {
            injector = value;
          },
          ...permissionSettings,
          resume: run.nativeSessionId,
          sdkOptions: undefined,
          sessionId: undefined,
          sessionStore: undefined,
          settingSources: [],
          spawnClaudeCodeProcess: options.spawnClaudeCodeProcess,
          streamingInput: "always",
          ...(mcpServer
            ? {
                mcpServers: {
                  foundry: {
                    instance: mcpServer as unknown as McpServer,
                    name: "foundry",
                    type: "sdk",
                  },
                },
              }
            : {}),
        };
        const model = options.createModel
          ? options.createModel(options.modelId, settings)
          : (await import("ai-sdk-provider-claude-code"))
              .createClaudeCode()
              .languageModel(options.modelId, settings);
        const result = await model.doStream({
          abortSignal: abort.signal,
          ...(run.responseFormat ? { responseFormat: run.responseFormat } : {}),
          prompt: [
            {
              content: [{ text: inputText(run.input), type: "text" }],
              role: "user",
            },
          ],
        });
        return consume(result.stream, finish, tools.isDeferredInterrupt);
      } catch (error) {
        await finish();
        throw error;
      }
    },
    steer(input) {
      if (!injector) {
        throw new Error("Claude Code has no active turn to steer.");
      }
      return new Promise<void>((resolve, reject) => {
        injector?.inject(input, (delivered) =>
          delivered
            ? resolve()
            : reject(
                new Error(
                  "Claude Code turn ended before steering was delivered."
                )
              )
        );
      });
    },
    async stopActivity(id) {
      const taskId = activities?.taskId(id);
      if (!(taskId && controller)) {
        throw new Error("Claude Code task is no longer controllable.");
      }
      await controller.stopTask(taskId);
    },
  };
}
