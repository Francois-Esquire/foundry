import type { ModelCosts, ModelCostTier } from "@foundry/core/agents";

export interface ModelsDevCost {
  readonly cache_read?: number;
  readonly cache_write?: number;
  readonly input: number;
  readonly output: number;
  readonly tiers?: readonly {
    readonly cache_read?: number;
    readonly input: number;
    readonly output: number;
    readonly tier: { readonly size: number; readonly type: string };
  }[];
}

export interface ModelsDevModel {
  readonly cost?: ModelsDevCost;
}

export type ModelsDevCatalog = Record<string, ModelsDevModel>;

export interface ModelsDevIdOptions {
  readonly stripPrefixes?: readonly string[];
  readonly stripSuffixes?: readonly string[];
}

export interface ModelsDevIndex {
  readonly byBare: Map<string, string[]>;
  readonly byPath: Map<string, string>;
  readonly catalog: ModelsDevCatalog;
}

export interface CatalogModelRef {
  readonly id?: string;
  readonly modelId: string;
  readonly vendor?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isRate = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const optionalRate = (value: unknown): boolean =>
  value === undefined || isRate(value);

function validCost(value: unknown): ModelsDevCost | undefined {
  if (
    !(
      isObject(value) &&
      isRate(value.input) &&
      isRate(value.output) &&
      optionalRate(value.cache_read) &&
      optionalRate(value.cache_write)
    )
  ) {
    return;
  }
  const tiers: {
    readonly cache_read?: number;
    readonly input: number;
    readonly output: number;
    readonly tier: { readonly size: number; readonly type: string };
  }[] = [];
  if (value.tiers !== undefined) {
    if (!Array.isArray(value.tiers)) {
      return;
    }
    for (const tier of value.tiers) {
      const bracket = isObject(tier) ? tier.tier : undefined;
      if (
        !(
          isObject(tier) &&
          isRate(tier.input) &&
          isRate(tier.output) &&
          optionalRate(tier.cache_read) &&
          isObject(bracket) &&
          isRate(bracket.size) &&
          typeof bracket.type === "string"
        )
      ) {
        return;
      }
      tiers.push({
        input: tier.input,
        output: tier.output,
        ...(tier.cache_read === undefined
          ? {}
          : { cache_read: tier.cache_read as number }),
        tier: { size: bracket.size, type: bracket.type },
      });
    }
  }
  return {
    input: value.input,
    output: value.output,
    ...(value.cache_read === undefined
      ? {}
      : { cache_read: value.cache_read as number }),
    ...(value.cache_write === undefined
      ? {}
      : { cache_write: value.cache_write as number }),
    ...(tiers.length > 0 ? { tiers } : {}),
  };
}

function firstPartyCost(
  key: string,
  model: Record<string, unknown>,
  providers: Record<string, unknown>
): ModelsDevCost | undefined {
  if (model.open_weights === true) {
    return;
  }
  const slash = key.indexOf("/");
  if (slash === -1) {
    return;
  }
  const providerKey = key.slice(0, slash);
  const modelKey = key.slice(slash + 1);
  const provider = Object.hasOwn(providers, providerKey)
    ? providers[providerKey]
    : undefined;
  const models = isObject(provider) ? provider.models : undefined;
  const entry =
    isObject(models) && Object.hasOwn(models, modelKey)
      ? models[modelKey]
      : undefined;
  return isObject(entry) ? validCost(entry.cost) : undefined;
}

export function modelsDevCatalog(
  payload: unknown
): ModelsDevCatalog | undefined {
  if (!(isObject(payload) && isObject(payload.models))) {
    return;
  }
  const providers = isObject(payload.providers) ? payload.providers : {};
  const catalog = Object.create(null) as ModelsDevCatalog;
  for (const [key, model] of Object.entries(payload.models)) {
    if (isObject(model)) {
      const cost = firstPartyCost(key, model, providers);
      catalog[key] = cost ? { cost } : {};
    }
  }
  return catalog;
}

function canon(value: string): string {
  return value
    .toLowerCase()
    .replace(/[._]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function indexModelsDev(catalog: ModelsDevCatalog): ModelsDevIndex {
  const byPath = new Map<string, string>();
  const byBare = new Map<string, string[]>();
  for (const key of Object.keys(catalog)) {
    byPath.set(canon(key), key);
    const slash = key.indexOf("/");
    if (slash === -1) {
      continue;
    }
    const bare = canon(key.slice(slash + 1));
    byBare.set(bare, [...(byBare.get(bare) ?? []), key]);
  }
  return { byBare, byPath, catalog };
}

export function matchModelsDevId(
  def: CatalogModelRef,
  index: ModelsDevIndex,
  options?: ModelsDevIdOptions
): string | undefined {
  const attempt = (modelId: string): string | undefined => {
    if (modelId.includes("/")) {
      const hit = index.byPath.get(canon(modelId));
      if (hit) {
        return hit;
      }
    }
    if (def.vendor) {
      const hit = index.byPath.get(canon(`${def.vendor}/${modelId}`));
      if (hit) {
        return hit;
      }
    }
    const bare = index.byBare.get(canon(modelId));
    if (bare?.length === 1) {
      return bare[0];
    }
    return undefined;
  };

  const direct = attempt(def.modelId);
  if (direct) {
    return direct;
  }

  let stripped = def.modelId;
  for (const prefix of options?.stripPrefixes ?? []) {
    if (stripped.startsWith(prefix)) {
      stripped = stripped.slice(prefix.length);
    }
  }
  for (const suffix of options?.stripSuffixes ?? []) {
    if (stripped.endsWith(suffix)) {
      stripped = stripped.slice(0, -suffix.length);
    }
  }
  return stripped === def.modelId ? undefined : attempt(stripped);
}

function toTiers(
  base: number,
  tiers: NonNullable<ModelsDevCost["tiers"]>,
  pick: (tier: NonNullable<ModelsDevCost["tiers"]>[number]) => number
): ModelCostTier[] {
  const sorted = [...tiers].sort((a, b) => a.tier.size - b.tier.size);
  const brackets: ModelCostTier[] = [];
  let rate = base;
  let floor = 0;
  for (const tier of sorted) {
    brackets.push({
      costPer1M: rate,
      maxTokens: tier.tier.size,
      minTokens: floor,
    });
    rate = pick(tier);
    floor = tier.tier.size;
  }
  brackets.push({ costPer1M: rate, minTokens: floor });
  return brackets;
}

export function lookupModelsDevCosts(
  def: CatalogModelRef,
  index: ModelsDevIndex,
  options?: ModelsDevIdOptions
): ModelCosts | undefined {
  const key = matchModelsDevId(def, index, options);
  if (key === undefined) {
    return undefined;
  }
  const meta = Object.hasOwn(index.catalog, key)
    ? index.catalog[key]?.cost
    : undefined;
  if (!meta) {
    return undefined;
  }
  return {
    input: meta.input,
    output: meta.output,
    ...(meta.cache_read === undefined ? {} : { cachedInput: meta.cache_read }),
    ...(meta.cache_write === undefined ? {} : { cacheWrite: meta.cache_write }),
    ...(meta.tiers?.length
      ? {
          inputTiers: toTiers(meta.input, meta.tiers, (tier) => tier.input),
          outputTiers: toTiers(meta.output, meta.tiers, (tier) => tier.output),
        }
      : {}),
  };
}
