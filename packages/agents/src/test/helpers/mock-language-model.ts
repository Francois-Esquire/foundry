import type {
  LanguageModelV4StreamPart,
  SharedV4ProviderMetadata,
} from "@ai-sdk/provider";
import type { AgentModel, ModelLimits, ModelRoute } from "@foundry/core/agents";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";

type GenerateResult = Awaited<
  ReturnType<InstanceType<typeof MockLanguageModelV4>["doGenerate"]>
>;
type StreamResult = Awaited<
  ReturnType<InstanceType<typeof MockLanguageModelV4>["doStream"]>
>;
type FinishReason = GenerateResult["finishReason"];
type Usage = GenerateResult["usage"];

const emptyUsage: Usage = {
  inputTokens: {
    cacheRead: 0,
    cacheWrite: 0,
    noCache: 0,
    total: 0,
  },
  outputTokens: {
    reasoning: 0,
    text: 0,
    total: 0,
  },
};

const stopReason: FinishReason = {
  raw: undefined,
  unified: "stop",
};

const toolCallsReason: FinishReason = {
  raw: undefined,
  unified: "tool-calls",
};

export function textGenerateResult(text: string): GenerateResult {
  return {
    content: [{ text, type: "text" }],
    finishReason: stopReason,
    usage: emptyUsage,
    warnings: [],
  };
}

export function toolCallStreamResult(
  toolCallId: string,
  toolName: string,
  input: unknown,
  usage: Usage = emptyUsage
): StreamResult {
  return {
    stream: simulateReadableStream({
      chunks: [
        {
          input: JSON.stringify(input),
          toolCallId,
          toolName,
          type: "tool-call",
        },
        {
          finishReason: toolCallsReason,
          type: "finish",
          usage,
        },
      ],
    }),
  };
}

export function textStreamResult(text: string): StreamResult {
  return {
    stream: simulateReadableStream({
      chunks: [
        { id: "text-1", type: "text-start" },
        { delta: text, id: "text-1", type: "text-delta" },
        { id: "text-1", type: "text-end" },
        {
          finishReason: stopReason,
          type: "finish",
          usage: emptyUsage,
        },
      ],
    }),
  };
}

function scriptResponses<T>(responses: T[]): () => T {
  let step = 0;
  return () => {
    const response = responses[step];
    step += 1;
    if (response === undefined) {
      throw new Error(`No mock response scripted for step ${step}`);
    }
    return response;
  };
}

export function createScriptedMockModel(options: {
  generate?: GenerateResult[];
  stream?: StreamResult[];
}): MockLanguageModelV4 {
  const generate = options.generate ?? [textGenerateResult("")];
  const stream = options.stream ?? [textStreamResult("")];
  const nextGenerate = scriptResponses(generate);
  const nextStream = scriptResponses(stream);

  return new MockLanguageModelV4({
    doGenerate: () => Promise.resolve(nextGenerate()),
    doStream: () => Promise.resolve(nextStream()),
  });
}

export function routed(
  model: MockLanguageModelV4,
  route: ModelRoute,
  limits?: ModelLimits
): AgentModel {
  return Object.assign(model, { limits, route });
}

export type { GenerateResult, StreamResult };

type ReplyPart = LanguageModelV4StreamPart;

export function say(text: string, id = "text-1"): ReplyPart[] {
  return [
    { id, type: "text-start" },
    { delta: text, id, type: "text-delta" },
    { id, type: "text-end" },
  ];
}

export function think(text: string, id = "reasoning-1"): ReplyPart[] {
  return [
    { id, type: "reasoning-start" },
    { delta: text, id, type: "reasoning-delta" },
    { id, type: "reasoning-end" },
  ];
}

export function call(
  toolCallId: string,
  toolName: string,
  input: unknown,
  providerMetadata?: SharedV4ProviderMetadata
): ReplyPart[] {
  return [
    {
      input: JSON.stringify(input),
      toolCallId,
      toolName,
      type: "tool-call",
      ...(providerMetadata ? { providerMetadata } : {}),
    },
  ];
}

export function reply(
  parts: ReplyPart[][],
  tokens: { input?: number; output?: number; cached?: number } = {}
): StreamResult {
  const flat = parts.flat();
  const calls = flat.some((part) => part.type === "tool-call");
  const input = tokens.input ?? 0;
  const output = tokens.output ?? 0;
  return {
    stream: simulateReadableStream({
      chunks: [
        ...flat,
        {
          finishReason: calls ? toolCallsReason : stopReason,
          type: "finish",
          usage: {
            inputTokens: {
              cacheRead: tokens.cached ?? 0,
              cacheWrite: 0,
              noCache: input - (tokens.cached ?? 0),
              total: input,
            },
            outputTokens: { reasoning: 0, text: output, total: output },
          },
        },
      ],
    }),
  };
}
