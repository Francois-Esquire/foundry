import type {
  HarnessTurnDriver,
  SessionInput,
  StreamPart,
} from "@foundry/core/agents";
import { languageModelTextGenerator } from "@foundry/models";
import type { LocalDriver, ProviderPlugin } from "~/lib/providers/plugins";
import { claudeCode } from "~/providers/claude-code";
import { codex } from "~/providers/codex";
import { echoInstance } from "../helpers/echo";

function inputText(input: SessionInput): string {
  if (typeof input === "string") {
    return input;
  }
  return input.parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");
}

function echoLocalDriver(
  provider: ReturnType<typeof echoInstance>
): LocalDriver {
  return (setup): Promise<HarnessTurnDriver> => {
    const model = provider.languageModel?.(setup.modelId, {
      workingDirectory: setup.cwd,
    });
    if (!model) {
      return Promise.reject(
        new Error(`Echo provider "${provider.id}" has no language model.`)
      );
    }
    return Promise.resolve({
      capabilities: {
        interruption: true,
        nativeQuestions: false,
        resume: true,
        steering: false,
        structuredOutput: true,
        supportedRuntimeModes: [
          "approval-required",
          "auto-accept-edits",
          "auto",
          "full-access",
        ],
      },
      id: provider.id,
      async run(run) {
        run.signal.throwIfAborted();
        const result = await model.doGenerate({
          abortSignal: run.signal,
          prompt: [
            ...(setup.instructions
              ? [{ content: setup.instructions, role: "system" as const }]
              : []),
            {
              content: [{ text: inputText(run.input), type: "text" as const }],
              role: "user" as const,
            },
          ],
          ...(run.responseFormat
            ? {
                responseFormat: {
                  ...(run.responseFormat.description === undefined
                    ? {}
                    : { description: run.responseFormat.description }),
                  ...(run.responseFormat.name === undefined
                    ? {}
                    : { name: run.responseFormat.name }),
                  ...(run.responseFormat.schema === undefined
                    ? {}
                    : { schema: run.responseFormat.schema }),
                  type: "json" as const,
                },
              }
            : {}),
        });
        const text = result.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("");
        const inputTokens = result.usage.inputTokens.total ?? 0;
        const outputTokens = result.usage.outputTokens.total ?? 0;
        const stream: AsyncIterable<StreamPart> = {
          async *[Symbol.asyncIterator]() {
            if (text) {
              yield { id: "text-1", text, type: "text-delta" };
              yield { id: "text-1", type: "text-end" };
            }
            yield {
              finishReason: "stop",
              rawFinishReason: undefined,
              totalUsage: {
                inputTokenDetails: {
                  cacheReadTokens: result.usage.inputTokens.cacheRead,
                  cacheWriteTokens: result.usage.inputTokens.cacheWrite,
                  noCacheTokens: result.usage.inputTokens.noCache,
                },
                inputTokens,
                outputTokenDetails: {
                  reasoningTokens: result.usage.outputTokens.reasoning,
                  textTokens: result.usage.outputTokens.text,
                },
                outputTokens,
                totalTokens: inputTokens + outputTokens,
              },
              type: "finish",
            };
          },
        };
        return stream;
      },
    });
  };
}

function echo<S>(plugin: ProviderPlugin<S>) {
  const { create } = plugin;
  plugin.create = (setup) => {
    const created = create(setup);
    const provider = echoInstance(created.provider, () => undefined);
    const openModel = provider.languageModel;
    const defaultModelId =
      provider.defaults?.text ?? provider.models[0]?.modelId ?? "";
    const textGenerator =
      typeof openModel === "function"
        ? languageModelTextGenerator((modelId) =>
            openModel(modelId ?? defaultModelId)
          )
        : created.textGenerator;
    const echoProvider = textGenerator
      ? Object.assign(provider, { textGenerator })
      : provider;
    return {
      ...created,
      ...(created.execution
        ? {
            execution: {
              ...created.execution,
              assertAccount: undefined,
              localDriver: echoLocalDriver(provider),
            },
          }
        : {}),
      provider: echoProvider,
      ...(textGenerator === undefined ? {} : { textGenerator }),
    };
  };
}

echo(claudeCode);
echo(codex);
