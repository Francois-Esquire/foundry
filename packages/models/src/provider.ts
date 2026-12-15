import type {
  EmbeddingModelV4,
  ImageModelV4,
  LanguageModelV4,
  ProviderV4,
  SharedV4ProviderMetadata,
} from "@ai-sdk/provider";
import { modelErrors } from "./errors";
import type { ModelKind, ProviderModelDefinition } from "./model-definition";
import {
  languageModelTextGenerator,
  type TextGenerator,
} from "./text-generator";

export type TurnLimit = "native" | "steps" | "unsupported";

export interface LanguageModelOptions {
  nativeMaxTurns?: number;
  workingDirectory?: string;
}

export interface ReportedCost {
  readonly amount: number;
  readonly estimate?: true;
  readonly reference: string;
}

export interface Provider {
  readonly available: boolean;

  readonly defaults?: Partial<Record<ModelKind, string>>;
  dispose?(): Promise<void>;
  embeddingModel?(modelId: string): EmbeddingModelV4;
  readonly id: string;
  imageModel?(modelId: string): ImageModelV4;

  languageModel?(
    modelId: string,
    options?: LanguageModelOptions
  ): LanguageModelV4;
  readonly models: readonly ProviderModelDefinition[];
  reportedCallCost?(
    metadata: SharedV4ProviderMetadata | undefined
  ): ReportedCost | undefined;
  readonly textGenerator?: TextGenerator;
  readonly turnLimit?: TurnLimit;
}

const RAW_TEXT_GENERATORS = new WeakMap<TextGenerator, TextGenerator>();

export function rawTextGenerator(generator: TextGenerator): TextGenerator {
  return RAW_TEXT_GENERATORS.get(generator) ?? generator;
}

export function providerTextGenerator(
  provider: Pick<Provider, "defaults" | "id" | "models">,
  openLanguageModel: (modelId: string) => LanguageModelV4
): TextGenerator {
  const raw = languageModelTextGenerator((modelId) =>
    openLanguageModel(
      modelId ?? catalogRow(provider as Provider, "text").modelId
    )
  );
  const generator = languageModelTextGenerator((modelId) => {
    if (modelId !== undefined) {
      const row = provider.models.find(
        (entry) => entry.kind === "text" && entry.id === modelId
      );
      return openLanguageModel(row ? row.modelId : modelId);
    }
    return openLanguageModel(catalogRow(provider as Provider, "text").modelId);
  });
  RAW_TEXT_GENERATORS.set(generator, raw);
  return generator;
}

export function fromSdk(
  meta: Omit<Provider, "languageModel" | "embeddingModel" | "imageModel">,
  sdk: ProviderV4
): Provider {
  const languageModel = (modelId: string) => sdk.languageModel(modelId);
  return {
    ...meta,
    embeddingModel: (modelId) => sdk.embeddingModel(modelId),
    imageModel: (modelId) => sdk.imageModel(modelId),
    languageModel,
    textGenerator:
      meta.textGenerator ?? providerTextGenerator(meta, languageModel),
  };
}

export function catalogRow(
  provider: Provider,
  kind: ModelKind,
  id?: string
): ProviderModelDefinition {
  if (id !== undefined) {
    const row = provider.models.find(
      (entry) => entry.id === id && entry.kind === kind
    );
    if (row) {
      return row;
    }
    const other = provider.models.find((entry) => entry.id === id);
    if (other) {
      throw modelErrors.MODEL_KIND_MISMATCH({
        actual: other.kind,
        expected: kind,
        model: id,
        provider: provider.id,
      });
    }
    throw modelErrors.MODEL_NOT_FOUND({ model: id, searched: [provider.id] });
  }
  const preferred = provider.defaults?.[kind];
  const row =
    provider.models.find(
      (entry) => entry.id === preferred && entry.kind === kind
    ) ?? provider.models.find((entry) => entry.kind === kind);
  if (!row) {
    throw modelErrors.NO_MODEL_OF_KIND({ kind, provider: provider.id });
  }
  return row;
}

export function servesKind(provider: Provider, kind: ModelKind): boolean {
  return provider.models.some((m) => m.kind === kind);
}
