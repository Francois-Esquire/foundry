import type { LanguageModelV4 } from "@ai-sdk/provider";
import type { HarnessTurnDriver } from "@foundry/core/agents";
import type {
  ClaudeCodeQueryController,
  ClaudeCodeSettings,
  MessageInjector,
} from "ai-sdk-provider-claude-code";
import { inputText } from "../harness/payload";
import { type ClaudeActivities, createClaudeActivities } from "./activities";
import { claudeActivityHooks, claudeMessages, consume } from "./events";
import { createClaudeTools } from "./tools";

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

export function createClaudeCodeDriver(
  options: ClaudeCodeDriverOptions
): HarnessTurnDriver {
  let controller: ClaudeCodeQueryController | undefined;
  let injector: MessageInjector | undefined;
  let active: AbortController | undefined;
  let activities: ClaudeActivities | undefined;
  let activitiesSessionId: string | undefined;
  return {
    capabilities: { interruption: true, steering: true },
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
        run,
        signal: abort.signal,
      });
      const finish = async () => {
        tools.cleanup();
        await runActivities.endTurn();
        run.signal.removeEventListener("abort", forwardAbort);
        active = undefined;
        controller = undefined;
        injector = undefined;
      };
      try {
        const { createAiSdkMcpServer, createClaudeCode } = await import(
          "ai-sdk-provider-claude-code"
        );
        abort.signal.throwIfAborted();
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
          onSdkMessage: claudeMessages(run, runActivities, tools.report),
          onStreamStart: (value) => {
            injector = value;
          },
          permissionMode:
            run.profile.unresolved === "ask" && run.profile.mode === "attended"
              ? "default"
              : "dontAsk",
          resume: run.nativeSessionId,
          sdkOptions: undefined,
          sessionId: undefined,
          sessionStore: undefined,
          settingSources: [],
          spawnClaudeCodeProcess: options.spawnClaudeCodeProcess,
          streamingInput: "always",
          ...(run.tools
            ? {
                mcpServers: {
                  foundry: createAiSdkMcpServer("foundry", run.tools),
                },
              }
            : {}),
        };
        const model = options.createModel
          ? options.createModel(options.modelId, settings)
          : createClaudeCode().languageModel(options.modelId, settings);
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
        return consume(result.stream, finish);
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
