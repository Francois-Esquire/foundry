import {
  indexModelsDev,
  lookupModelsDevCosts,
  type ModelsDevCatalog,
  type ModelsDevIdOptions,
  type ModelsDevIndex,
} from "./catalog/models-dev";
import type { ModelCosts, ModelCostTier } from "./model-definition";

const PER_MILLION = 1_000_000;

function tierRate(
  tiers: ModelCostTier[] | undefined,
  selectorTokens: number,
  flat: number
): number {
  if (!tiers || tiers.length === 0) {
    return flat;
  }
  for (const tier of tiers) {
    if (
      selectorTokens >= tier.minTokens &&
      (tier.maxTokens === undefined || selectorTokens < tier.maxTokens)
    ) {
      return tier.costPer1M;
    }
  }
  return flat;
}

export interface CostUsageCounts {
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Gross input tokens (including cache reads and writes). Ignored when `uncachedInputTokens` is provided. */
  inputTokens?: number;
  outputTokens?: number;
  /** Reasoning tokens billed separately from `outputTokens`. */
  reasoningTokens?: number;
  /** Uncached input tokens only (disjoint from cache reads and writes). */
  uncachedInputTokens?: number;
}

export interface CostBreakdown {
  cacheRead: number;
  cacheWrite: number;
  input: number;
  output: number;
  reasoning: number;
  total: number;
}

export function costFromUsage(
  costs: ModelCosts,
  usage: CostUsageCounts
): CostBreakdown {
  const cacheReadTokens = usage.cacheReadTokens ?? 0;
  const cacheWriteTokens = usage.cacheWriteTokens ?? 0;
  const uncachedInput =
    usage.uncachedInputTokens === undefined
      ? Math.max(
          0,
          (usage.inputTokens ?? 0) - cacheReadTokens - cacheWriteTokens
        )
      : Math.max(0, usage.uncachedInputTokens);
  const grossInput =
    usage.uncachedInputTokens === undefined
      ? (usage.inputTokens ?? 0)
      : uncachedInput + cacheReadTokens + cacheWriteTokens;

  const inputRate = tierRate(costs.inputTiers, grossInput, costs.input);
  const outputRate = tierRate(costs.outputTiers, grossInput, costs.output);

  const input = (uncachedInput / PER_MILLION) * inputRate;
  const output = ((usage.outputTokens ?? 0) / PER_MILLION) * outputRate;
  const reasoning = ((usage.reasoningTokens ?? 0) / PER_MILLION) * outputRate;
  const cacheRead =
    (cacheReadTokens / PER_MILLION) * (costs.cachedInput ?? inputRate);
  const cacheWrite =
    (cacheWriteTokens / PER_MILLION) * (costs.cacheWrite ?? inputRate);

  return {
    cacheRead,
    cacheWrite,
    input,
    output,
    reasoning,
    total: input + output + reasoning + cacheRead + cacheWrite,
  };
}

export type ModelsDevCatalogSource =
  | ModelsDevCatalog
  | (() => ModelsDevCatalog | undefined);

export interface CatalogModelRef {
  readonly id?: string;
  readonly modelId: string;
  readonly vendor?: string;
}

export interface CatalogPriceLookup {
  price(
    model: CatalogModelRef,
    usage: CostUsageCounts,
    options?: ModelsDevIdOptions
  ): CostBreakdown | undefined;
  rates(
    model: CatalogModelRef,
    options?: ModelsDevIdOptions
  ): ModelCosts | undefined;
}

export function createCatalogPricing(
  source: ModelsDevCatalogSource
): CatalogPriceLookup {
  let cachedCatalog: ModelsDevCatalog | undefined;
  let cachedIndex: ModelsDevIndex | undefined;
  let cachedRates = new Map<string, ModelCosts | undefined>();

  const resolveIndex = (): ModelsDevIndex | undefined => {
    const catalog = typeof source === "function" ? source() : source;
    if (!catalog) {
      return undefined;
    }
    if (catalog !== cachedCatalog) {
      cachedCatalog = catalog;
      cachedIndex = indexModelsDev(catalog);
      cachedRates = new Map();
    }
    return cachedIndex;
  };

  const rates = (
    model: CatalogModelRef,
    options?: ModelsDevIdOptions
  ): ModelCosts | undefined => {
    const index = resolveIndex();
    if (!index) {
      return undefined;
    }
    const def = {
      id: model.id ?? model.modelId,
      modelId: model.modelId,
      ...(model.vendor === undefined ? {} : { vendor: model.vendor }),
    };
    if (options) {
      const found = lookupModelsDevCosts(def, index, options);
      return found ? structuredClone(found) : undefined;
    }
    const cacheKey = `${model.vendor ?? ""}\0${model.modelId}`;
    if (!cachedRates.has(cacheKey)) {
      cachedRates.set(cacheKey, lookupModelsDevCosts(def, index));
    }
    const found = cachedRates.get(cacheKey);
    return found ? structuredClone(found) : undefined;
  };

  const price = (
    model: CatalogModelRef,
    usage: CostUsageCounts,
    options?: ModelsDevIdOptions
  ): CostBreakdown | undefined => {
    const found = rates(model, options);
    return found ? costFromUsage(found, usage) : undefined;
  };

  return { price, rates };
}

export const CLAUDE_CODE_FRESH = { field: "claudeCodeFresh", key: "foundry" };

export function claudeCodeCallCost(
  metadata: Readonly<Record<string, unknown>> | undefined
): number | undefined {
  const field = (key: string, name: string): unknown => {
    const entry = metadata?.[key];
    return typeof entry === "object" && entry !== null
      ? (entry as Record<string, unknown>)[name]
      : undefined;
  };
  if (field(CLAUDE_CODE_FRESH.key, CLAUDE_CODE_FRESH.field) !== true) {
    return;
  }
  const cost = field("claude-code", "costUsd");
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0
    ? cost
    : undefined;
}
