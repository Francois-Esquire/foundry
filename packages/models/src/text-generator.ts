import type { LanguageModelV4 } from "@ai-sdk/provider";
import {
  type FlexibleSchema,
  generateText,
  type LanguageModelUsage,
  Output,
} from "ai";

export interface TextGenerationOptions {
  readonly maxOutputTokens?: number;
  readonly modelId?: string;
  readonly prompt: string;
  readonly signal?: AbortSignal;
  readonly system?: string;
  readonly temperature?: number;
}

export interface StructuredGenerationOptions<OUTPUT>
  extends TextGenerationOptions {
  readonly schema: FlexibleSchema<OUTPUT>;
}

export interface TextGenerationResult {
  readonly text: string;
  readonly usage?: LanguageModelUsage;
}

export interface StructuredGenerationResult<OUTPUT>
  extends TextGenerationResult {
  readonly output: OUTPUT;
}

export interface TextGenerator {
  generate(options: TextGenerationOptions): Promise<TextGenerationResult>;
  generateObject<OUTPUT>(
    options: StructuredGenerationOptions<OUTPUT>
  ): Promise<StructuredGenerationResult<OUTPUT>>;
}

function callOptions(model: LanguageModelV4, options: TextGenerationOptions) {
  return {
    ...(options.signal === undefined ? {} : { abortSignal: options.signal }),
    ...(options.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: options.maxOutputTokens }),
    model,
    prompt: options.prompt,
    ...(options.system === undefined ? {} : { system: options.system }),
    ...(options.temperature === undefined
      ? {}
      : { temperature: options.temperature }),
  };
}

export function languageModelTextGenerator(
  resolveModel: LanguageModelV4 | ((modelId?: string) => LanguageModelV4)
): TextGenerator {
  const modelFor = (modelId?: string): LanguageModelV4 =>
    typeof resolveModel === "function" ? resolveModel(modelId) : resolveModel;

  return {
    async generate(options) {
      const result = await generateText(
        callOptions(modelFor(options.modelId), options)
      );
      return {
        text: result.text,
        usage: result.usage,
      };
    },
    async generateObject(options) {
      const result = await generateText({
        ...callOptions(modelFor(options.modelId), options),
        output: Output.object({ schema: options.schema }),
      });
      return {
        output: result.output,
        text: result.text,
        usage: result.usage,
      };
    },
  };
}
