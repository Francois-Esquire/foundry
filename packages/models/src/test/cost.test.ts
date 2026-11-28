import { describe, expect, it } from "vitest";

import { modelsDevCatalog } from "../catalog/models-dev";
import { costFromUsage, createCatalogPricing } from "../cost";

const RATES = { cachedInput: 0.3, cacheWrite: 3.75, input: 3, output: 15 };

describe("costFromUsage", () => {
  it("prices plain input + output", () => {
    const c = costFromUsage(RATES, { inputTokens: 1_000_000, outputTokens: 0 });
    expect(c.input).toBeCloseTo(3);
    expect(c.total).toBeCloseTo(3);
  });

  it("treats inputTokens as gross — cache reads are split out, not double-charged", () => {
    const c = costFromUsage(RATES, {
      cacheReadTokens: 3500,
      inputTokens: 4000,
      outputTokens: 63,
    });
    expect(c.input).toBeCloseTo((500 / 1e6) * 3);
    expect(c.cacheRead).toBeCloseTo((3500 / 1e6) * 0.3);
    expect(c.output).toBeCloseTo((63 / 1e6) * 15);
    expect(c.total).toBeCloseTo(c.input + c.output + c.cacheRead);
  });

  it("never goes negative when cache exceeds gross input", () => {
    const c = costFromUsage(RATES, {
      cacheReadTokens: 500,
      inputTokens: 100,
    });
    expect(c.input).toBe(0);
  });

  it("falls back to the input rate when a cache rate is absent", () => {
    const c = costFromUsage(
      { input: 3, output: 15 },
      { cacheReadTokens: 1000, inputTokens: 1000 }
    );
    expect(c.cacheRead).toBeCloseTo((1000 / 1e6) * 3);
  });

  it("bills reasoning at the output rate", () => {
    const c = costFromUsage(RATES, { reasoningTokens: 1_000_000 });
    expect(c.reasoning).toBeCloseTo(15);
  });

  const TIERED = {
    cachedInput: 0.24,
    input: 1.2,
    inputTiers: [
      { costPer1M: 1.2, maxTokens: 32_001, minTokens: 0 },
      { costPer1M: 2.4, maxTokens: 128_001, minTokens: 32_001 },
      { costPer1M: 3, minTokens: 128_001 },
    ],
    output: 6,
    outputTiers: [
      { costPer1M: 6, maxTokens: 32_001, minTokens: 0 },
      { costPer1M: 12, maxTokens: 128_001, minTokens: 32_001 },
      { costPer1M: 15, minTokens: 128_001 },
    ],
  };

  it("prices a tiered model at the lowest tier for a small prompt", () => {
    const c = costFromUsage(TIERED, {
      inputTokens: 1000,
      outputTokens: 1000,
    });
    expect(c.input).toBeCloseTo((1000 / 1e6) * 1.2);
    expect(c.output).toBeCloseTo((1000 / 1e6) * 6);
  });

  it("selects the mid tier by gross prompt size and applies it to both input and output", () => {
    const c = costFromUsage(TIERED, {
      inputTokens: 100_000,
      outputTokens: 1000,
    });
    expect(c.input).toBeCloseTo((100_000 / 1e6) * 2.4);
    expect(c.output).toBeCloseTo((1000 / 1e6) * 12);
  });

  it("selects the open-ended top tier above the last bracket", () => {
    const c = costFromUsage(TIERED, {
      inputTokens: 200_000,
      outputTokens: 1000,
    });
    expect(c.input).toBeCloseTo((200_000 / 1e6) * 3);
    expect(c.output).toBeCloseTo((1000 / 1e6) * 15);
  });

  it("bills reasoning at the selected output tier", () => {
    const c = costFromUsage(TIERED, {
      inputTokens: 100_000,
      reasoningTokens: 1000,
    });
    expect(c.reasoning).toBeCloseTo((1000 / 1e6) * 12);
  });

  it("prices uncachedInputTokens directly without subtracting cache counts and selects tiers by gross input", () => {
    const c = costFromUsage(TIERED, {
      cacheReadTokens: 90_000,
      outputTokens: 1000,
      uncachedInputTokens: 10_000,
    });
    // Gross input is 100_000 -> mid tier (input 2.4, output 12)
    expect(c.input).toBeCloseTo((10_000 / 1e6) * 2.4);
    expect(c.cacheRead).toBeCloseTo((90_000 / 1e6) * 0.24);
    expect(c.output).toBeCloseTo((1000 / 1e6) * 12);
    expect(c.total).toBeCloseTo(c.input + c.cacheRead + c.output);
  });
});

describe("createCatalogPricing", () => {
  const CATALOG = modelsDevCatalog({
    models: {
      "anthropic/claude-sonnet-4-5": { name: "Claude Sonnet 4.5" },
      "openai/gpt-5.5": { name: "GPT-5.5" },
    },
    providers: {
      anthropic: {
        models: {
          "claude-sonnet-4-5": {
            cost: { cache_read: 0.3, cache_write: 3.75, input: 3, output: 15 },
          },
        },
      },
      openai: {
        models: {
          "gpt-5.5": {
            cost: {
              cache_read: 0.5,
              input: 5,
              output: 30,
              tiers: [
                {
                  cache_read: 1,
                  input: 10,
                  output: 45,
                  tier: { size: 272_000, type: "context" },
                },
              ],
            },
          },
        },
      },
    },
  });

  it("looks up rates and prices usage from an injected catalog without global state", () => {
    expect(CATALOG).toBeDefined();
    const pricing = createCatalogPricing(CATALOG ?? {});
    const rates = pricing.rates({
      modelId: "claude-sonnet-4-5",
      vendor: "anthropic",
    });
    expect(rates).toEqual({
      cachedInput: 0.3,
      cacheWrite: 3.75,
      input: 3,
      output: 15,
    });

    const cost = pricing.price(
      { modelId: "claude-sonnet-4-5", vendor: "anthropic" },
      {
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 1_000_000,
        outputTokens: 1_000_000,
        uncachedInputTokens: 1_000_000,
      }
    );
    expect(cost?.total).toBeCloseTo(22.05, 9);
    expect(
      pricing.price({ modelId: "unknown-model", vendor: "anthropic" }, {})
    ).toBeUndefined();
  });

  it("supports deferred catalog sources and refreshes when the catalog reference changes", () => {
    let current: typeof CATALOG;
    const pricing = createCatalogPricing(() => current);

    expect(
      pricing.rates({ modelId: "claude-sonnet-4-5", vendor: "anthropic" })
    ).toBeUndefined();

    current = CATALOG;
    expect(
      pricing.rates({ modelId: "claude-sonnet-4-5", vendor: "anthropic" })
        ?.input
    ).toBe(3);

    const updated = modelsDevCatalog({
      models: { "anthropic/claude-sonnet-4-5": {} },
      providers: {
        anthropic: {
          models: {
            "claude-sonnet-4-5": { cost: { input: 9, output: 45 } },
          },
        },
      },
    });
    current = updated;
    expect(
      pricing.rates({ modelId: "claude-sonnet-4-5", vendor: "anthropic" })
    ).toEqual({ input: 9, output: 45 });
  });

  it("clones returned rates so callers cannot mutate the cache", () => {
    const pricing = createCatalogPricing(CATALOG ?? {});
    const first = pricing.rates({
      modelId: "claude-sonnet-4-5",
      vendor: "anthropic",
    });
    if (first) {
      first.input = 999;
    }
    expect(
      pricing.rates({ modelId: "claude-sonnet-4-5", vendor: "anthropic" })
        ?.input
    ).toBe(3);
  });

  it("applies prefix/suffix stripping options and tiered catalog rates", () => {
    const pricing = createCatalogPricing(CATALOG ?? {});
    const rates = pricing.rates(
      { modelId: "openai/gpt-5.5:thinking", vendor: "openai" },
      { stripSuffixes: [":thinking"] }
    );
    expect(rates?.input).toBe(5);
    expect(rates?.inputTiers).toHaveLength(2);

    const highTier = pricing.price(
      { modelId: "gpt-5.5", vendor: "openai" },
      { inputTokens: 300_000, outputTokens: 1_000_000 }
    );
    expect(highTier?.input).toBeCloseTo(3);
    expect(highTier?.output).toBeCloseTo(45);
  });
});
