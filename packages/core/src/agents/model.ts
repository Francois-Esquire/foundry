import type { LanguageModelV4 } from "@ai-sdk/provider";

export interface ModelRoute {
  readonly harness?: string;
  readonly id: string;
  readonly provider?: string;
}

export interface ModelCostTier {
  costPer1M: number;
  maxTokens?: number;
  minTokens: number;
}

export interface ModelCosts {
  cachedInput?: number;
  cacheWrite?: number;
  input: number;
  inputTiers?: ModelCostTier[];
  output: number;
  outputTiers?: ModelCostTier[];
}

export interface ModelLimits {
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
}

export interface AgentModel extends LanguageModelV4 {
  readonly limits?: ModelLimits;
  readonly route?: ModelRoute;
}

export function routeOf(model: AgentModel): ModelRoute {
  return model.route ?? { id: model.modelId, provider: model.provider };
}
