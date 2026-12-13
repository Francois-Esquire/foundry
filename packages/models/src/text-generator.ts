import type { LanguageModelV4 } from "@ai-sdk/provider";
import {
  asSchema,
  type FlexibleSchema,
  generateText,
  type LanguageModelUsage,
  Output,
} from "ai";
import { z } from "zod";

const SINGLE_JSON_FENCE_PATTERN =
  /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i;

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

function unwrapJsonCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = SINGLE_JSON_FENCE_PATTERN.exec(trimmed);
  return match?.[1] === undefined ? trimmed : match[1].trim();
}

export async function validateFlexibleSchema<OUTPUT>(
  schema: FlexibleSchema<OUTPUT>,
  value: unknown,
  errorMessage: string
): Promise<OUTPUT> {
  const resolved = asSchema(schema);
  if (!resolved.validate) {
    const json = (await resolved.jsonSchema) as Parameters<
      typeof z.fromJSONSchema
    >[0];
    const parsed = z.fromJSONSchema(json).safeParse(value);
    if (!parsed.success) {
      throw new Error(errorMessage);
    }
    return parsed.data as OUTPUT;
  }
  const validated = await resolved.validate(value);
  if (!validated.success) {
    throw new Error(errorMessage);
  }
  return validated.value;
}

export async function structuredFromText<OUTPUT>(
  label: string,
  request: StructuredGenerationOptions<OUTPUT>,
  invoke: (schema: unknown) => Promise<{
    readonly candidate?: unknown;
    readonly text?: string;
    readonly usage?: LanguageModelUsage;
  }>,
  options?: { readonly includeCause?: boolean; readonly unwrapFence?: boolean }
): Promise<StructuredGenerationResult<OUTPUT>> {
  const rawSchema = await asSchema(request.schema).jsonSchema;
  const { candidate, text, usage } = await invoke(rawSchema);
  const errorMessage = `${label} returned invalid structured output.`;
  let value: unknown = candidate;
  if (value === undefined && typeof text === "string") {
    let parseError: unknown;
    let parsed = true;
    try {
      value = JSON.parse(
        options?.unwrapFence ? unwrapJsonCodeFence(text) : text
      );
    } catch (error) {
      parsed = false;
      parseError = error;
    }
    if (!parsed) {
      throw new Error(
        errorMessage,
        options?.includeCause === false ? undefined : { cause: parseError }
      );
    }
  }
  const output = await validateFlexibleSchema(
    request.schema,
    value,
    errorMessage
  );
  return {
    output,
    text: typeof text === "string" ? text : JSON.stringify(output),
    ...(usage === undefined ? {} : { usage }),
  };
}
