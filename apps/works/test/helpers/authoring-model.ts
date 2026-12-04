import { Models, type Provider } from "@foundry.sh/marbles/lib";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";

type LanguageModelV4StreamPart =
  Awaited<
    ReturnType<MockLanguageModelV4["doStream"]>
  >["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

interface ScriptedUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export type ScriptedStep =
  | {
      readonly tools: readonly { name: string; input: unknown }[];
      readonly wait?: () => Promise<void>;
    }
  | { readonly text: string; readonly usage?: ScriptedUsage }
  | {
      readonly error: string;
      readonly partialText?: string;
      readonly usage?: ScriptedUsage;
    }
  | { readonly hold: true; readonly onStart?: () => void };

function toModelUsage(custom?: ScriptedUsage) {
  const input = custom?.inputTokens ?? 1;
  const output = custom?.outputTokens ?? 1;
  return {
    inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: input, total: input },
    outputTokens: { reasoning: 0, text: output, total: output },
  };
}

function chunks(step: ScriptedStep, call: number): LanguageModelV4StreamPart[] {
  if ("tools" in step) {
    return [
      ...step.tools.map(
        (tool, index): LanguageModelV4StreamPart => ({
          input: JSON.stringify(tool.input),
          toolCallId: `call-${call}-${index}`,
          toolName: tool.name,
          type: "tool-call",
        })
      ),
      {
        finishReason: { raw: undefined, unified: "tool-calls" },
        type: "finish",
        usage: toModelUsage(),
      },
    ];
  }
  if ("error" in step) {
    return [
      ...(step.partialText === undefined
        ? []
        : [
            { id: "text", type: "text-start" } as const,
            {
              delta: step.partialText,
              id: "text",
              type: "text-delta",
            } as const,
            { id: "text", type: "text-end" } as const,
          ]),
      ...(step.usage === undefined
        ? []
        : [
            {
              finishReason: { raw: undefined, unified: "error" },
              type: "finish",
              usage: toModelUsage(step.usage),
            } as const,
          ]),
      { error: new Error(step.error), type: "error" },
    ];
  }
  const text = "text" in step ? step.text : "";
  const usage = toModelUsage("usage" in step ? step.usage : undefined);
  return [
    { id: "text", type: "text-start" },
    { delta: text, id: "text", type: "text-delta" },
    { id: "text", type: "text-end" },
    {
      finishReason: { raw: undefined, unified: "stop" },
      type: "finish",
      usage,
    },
  ];
}

export function scriptedModels(script: ScriptedStep[]) {
  const { prompts, provider } = scriptedProvider(script);
  return { models: new Models({ providers: [provider] }), prompts };
}

export function credentialedScriptedModels(script: ScriptedStep[]) {
  const { prompts, provider } = scriptedProvider(script);
  const keys: string[] = [];
  const models = new Models({ providers: [provider] });
  const factories = {
    gateway: ({ config }: { config: { apiKey?: string; baseURL: string } }) => {
      if (config.apiKey) {
        keys.push(config.apiKey);
      }
      return { ...provider, available: !!config.apiKey };
    },
  };
  return { factories, keys, models, prompts };
}

function scriptedProvider(script: ScriptedStep[]) {
  let call = 0;
  const prompts: unknown[] = [];
  const provider: Provider = {
    available: true,
    id: "scripted",
    languageModel: () =>
      new MockLanguageModelV4({
        doStream: async ({ abortSignal, prompt }) => {
          prompts.push(prompt);
          const step = script[call] ?? { text: "Done." };
          call += 1;
          if ("tools" in step) {
            await step.wait?.();
          }
          if ("hold" in step) {
            step.onStart?.();
            return {
              stream: new ReadableStream<LanguageModelV4StreamPart>({
                start(controller) {
                  abortSignal?.addEventListener(
                    "abort",
                    () => controller.error(abortSignal.reason),
                    { once: true }
                  );
                },
              }),
            };
          }
          return {
            stream: simulateReadableStream({ chunks: chunks(step, call) }),
          };
        },
      }),
    models: [{ id: "scripted/coder", kind: "text", modelId: "coder" }],
  };
  return { prompts, provider };
}
