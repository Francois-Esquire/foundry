import type { AgentModel } from "@foundry/core/agents";
import type {
  AgentCallParameters,
  AgentStreamParameters,
  GenerateTextResult,
  Output,
  StreamTextResult,
  ToolLoopAgentSettings,
  ToolSet,
} from "ai";
import { smoothStream, ToolLoopAgent } from "ai";

export interface SmoothStreamSettings {
  readonly chunking?: "line" | "word";
  readonly delayInMs?: number | null;
}

export type LoopAgentSettings = Omit<
  ToolLoopAgentSettings<never, ToolSet>,
  "model" | "onFinish"
> & {
  model: AgentModel;
  onFinish?: (result: unknown) => void;
  smooth?: boolean | SmoothStreamSettings;
};

export type TurnSettings = Pick<
  ToolLoopAgentSettings<never, ToolSet>,
  | "activeTools"
  | "frequencyPenalty"
  | "maxOutputTokens"
  | "presencePenalty"
  | "providerOptions"
  | "reasoning"
  | "seed"
  | "stopSequences"
  | "stopWhen"
  | "temperature"
  | "toolChoice"
  | "topK"
  | "topP"
> & {
  smooth?: boolean | SmoothStreamSettings;
};

export const TURN_SETTINGS = [
  "activeTools",
  "frequencyPenalty",
  "maxOutputTokens",
  "presencePenalty",
  "providerOptions",
  "reasoning",
  "seed",
  "smooth",
  "stopSequences",
  "stopWhen",
  "temperature",
  "toolChoice",
  "topK",
  "topP",
] as const satisfies readonly (keyof TurnSettings)[];

export type TurnCallSettings<OUTPUT extends Output.Output = never> =
  TurnSettings & { output?: OUTPUT };

export type LoopAgentCallParameters<OUTPUT extends Output.Output = never> =
  AgentCallParameters<never, ToolSet> &
    TurnCallSettings<OUTPUT> & {
      runtimeContext?: Record<PropertyKey, unknown>;
    };
export type LoopAgentStreamParameters<OUTPUT extends Output.Output = never> =
  AgentStreamParameters<never, ToolSet> &
    TurnCallSettings<OUTPUT> & {
      runtimeContext?: Record<PropertyKey, unknown>;
    };

export interface TurnContext {
  sessionId: string;
}

export class LoopAgent extends ToolLoopAgent<never, ToolSet> {
  readonly #smooth: boolean | SmoothStreamSettings | undefined;

  constructor(settings: LoopAgentSettings) {
    const { smooth, ...rest } = settings;
    super(rest);
    this.#smooth = smooth;
  }

  override async stream<OUTPUT extends Output.Output = never>(
    opts: LoopAgentStreamParameters<OUTPUT>
  ): Promise<StreamTextResult<ToolSet, Record<string, unknown>, OUTPUT>> {
    if (opts.abortSignal?.aborted) {
      throw opts.abortSignal.reason instanceof Error
        ? opts.abortSignal.reason
        : new Error("Turn aborted.");
    }
    const { smooth: turnSmooth, ...streamOpts } = opts;
    const smoothSetting = turnSmooth ?? this.#smooth;
    return (await super.stream({
      ...streamOpts,
      ...(streamOpts.output || !smoothSetting
        ? {}
        : {
            experimental_transform: smoothStream({
              chunking: "line",
              delayInMs: 20,
              ...(typeof smoothSetting === "object" ? smoothSetting : {}),
            }),
          }),
    })) as unknown as StreamTextResult<
      ToolSet,
      Record<string, unknown>,
      OUTPUT
    >;
  }

  override async generate<OUTPUT extends Output.Output = never>(
    opts: LoopAgentCallParameters<OUTPUT>
  ): Promise<GenerateTextResult<ToolSet, Record<string, unknown>, OUTPUT>> {
    return (await super.generate(opts)) as unknown as GenerateTextResult<
      ToolSet,
      Record<string, unknown>,
      OUTPUT
    >;
  }
}
