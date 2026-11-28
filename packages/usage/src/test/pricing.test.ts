import { describe, expect, it, vi } from "vitest";
import { createUsage, meteredAccount } from "../index";
import {
  costFromUsage,
  createCatalogPricing,
  createModelsDevFeed,
  type ModelCosts,
  modelsDevCatalog,
} from "../pricing";
import {
  createAnthropic,
  detectAnthropicEnvBilling,
} from "../providers/anthropic";
import { createOpenAI, detectOpenAIEnvBilling } from "../providers/openai";

const TIERED: ModelCosts = {
  cachedInput: 0.24,
  input: 1.2,
  inputTiers: [
    { costPer1M: 1.2, maxTokens: 50_000, minTokens: 0 },
    { costPer1M: 2.4, maxTokens: 200_000, minTokens: 50_000 },
    { costPer1M: 4.8, minTokens: 200_000 },
  ],
  output: 6,
  outputTiers: [
    { costPer1M: 6, maxTokens: 50_000, minTokens: 0 },
    { costPer1M: 12, maxTokens: 200_000, minTokens: 50_000 },
    { costPer1M: 24, minTokens: 200_000 },
  ],
};

describe("pricing & catalog", () => {
  it("prices uncachedInputTokens directly and selects tiers by gross input", () => {
    const breakdown = costFromUsage(TIERED, {
      cacheReadTokens: 90_000,
      outputTokens: 1000,
      uncachedInputTokens: 10_000,
    });
    expect(breakdown.input).toBeCloseTo((10_000 / 1e6) * 2.4);
    expect(breakdown.cacheRead).toBeCloseTo((90_000 / 1e6) * 0.24);
    expect(breakdown.output).toBeCloseTo((1000 / 1e6) * 12);
    expect(breakdown.total).toBeCloseTo(
      breakdown.input + breakdown.cacheRead + breakdown.output
    );
  });

  it("looks up rates and prices from an injected catalog and refreshes on reference change", () => {
    const initial = modelsDevCatalog({
      models: { "anthropic/claude-sonnet-4-5": {} },
      providers: {
        anthropic: {
          models: {
            "claude-sonnet-4-5": {
              cost: {
                cache_read: 0.3,
                cache_write: 3.75,
                input: 3,
                output: 15,
              },
            },
          },
        },
      },
    });
    let current = initial;
    const pricing = createCatalogPricing(() => current);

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
    if (rates) {
      rates.input = 999;
    }
    expect(
      pricing.rates({ modelId: "claude-sonnet-4-5", vendor: "anthropic" })
        ?.input
    ).toBe(3);

    current = modelsDevCatalog({
      models: { "anthropic/claude-sonnet-4-5": {} },
      providers: {
        anthropic: {
          models: { "claude-sonnet-4-5": { cost: { input: 9, output: 45 } } },
        },
      },
    });
    expect(
      pricing.rates({ modelId: "claude-sonnet-4-5", vendor: "anthropic" })
    ).toEqual({ input: 9, output: 45 });
  });

  it("disables fetching when url is empty and aborts on dispose", async () => {
    const fetchMock = vi.fn();
    const disabled = createModelsDevFeed({
      fetch: fetchMock as unknown as typeof fetch,
      url: "",
    });
    await expect(disabled.loaded).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    let aborted = false;
    const hangingFetch = vi.fn(
      (_url: string | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        })
    );
    const live = createModelsDevFeed({
      fetch: hangingFetch as unknown as typeof fetch,
      url: "https://example.test/catalog.json",
    });
    live.dispose();
    await live.loaded;
    expect(aborted).toBe(true);
  });
});

describe("billing-mode detection & metered accounts", () => {
  it("detects metered vs allowance Anthropic environments and skips spawning CLI when metered", async () => {
    expect(
      detectAnthropicEnvBilling({ CLAUDE_CODE_USE_BEDROCK: "1" })?.billing
    ).toBe("metered");
    expect(
      detectAnthropicEnvBilling({ CLAUDE_CODE_USE_VERTEX: "true" })?.billing
    ).toBe("metered");
    expect(
      detectAnthropicEnvBilling({ CLAUDE_CODE_USE_FOUNDRY: "1" })?.billing
    ).toBe("metered");
    expect(
      detectAnthropicEnvBilling({
        ANTHROPIC_BASE_URL: "https://proxy.acme.internal",
      })?.billing
    ).toBe("metered");
    expect(
      detectAnthropicEnvBilling({
        ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      })
    ).toBeUndefined();
    expect(
      detectAnthropicEnvBilling({ ANTHROPIC_API_KEY: "sk-ant" })?.billing
    ).toBe("metered");
    expect(
      detectAnthropicEnvBilling({ CLAUDE_CODE_OAUTH_TOKEN: "oauth-tok" })
        ?.billing
    ).toBe("allowance");
    expect(
      detectAnthropicEnvBilling({
        ANTHROPIC_API_KEY: "sk-ant",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth-tok",
      })?.billing
    ).toBe("metered");

    const query = vi.fn();
    const provider = createAnthropic({ auth: "env", env: {}, query });
    const metered = provider({
      env: { ANTHROPIC_API_KEY: "sk-ant" },
      name: "claude-api",
    });
    expect(metered.billing).toBe("metered");
    const usage = createUsage();
    usage.add(metered);
    const snapshot = await usage.query("claude-api");
    expect(snapshot.billing).toBe("metered");
    expect(snapshot.limits).toEqual([]);
    expect(snapshot.unsupported).toContain("API key");
    expect(query).not.toHaveBeenCalled();
  });

  it("detects metered OpenAI environments and skips spawning codex app-server", async () => {
    expect(
      detectOpenAIEnvBilling({ OPENAI_API_KEY: "sk-openai" })?.billing
    ).toBe("metered");
    expect(detectOpenAIEnvBilling({ CODEX_API_KEY: "sk-codex" })?.billing).toBe(
      "metered"
    );
    expect(
      detectOpenAIEnvBilling({
        OPENAI_BASE_URL: "https://gateway.acme.internal/v1",
      })?.billing
    ).toBe("metered");
    expect(
      detectOpenAIEnvBilling({ OPENAI_BASE_URL: "https://api.openai.com/v1" })
    ).toBeUndefined();
    expect(
      detectOpenAIEnvBilling({
        AZURE_OPENAI_ENDPOINT: "https://east.openai.azure.com",
      })?.billing
    ).toBe("metered");

    const spawn = vi.fn();
    const provider = createOpenAI({ auth: "env", env: {}, spawn });
    const metered = provider({
      env: { OPENAI_API_KEY: "sk-openai" },
      name: "codex-api",
    });
    expect(metered.billing).toBe("metered");
    const usage = createUsage();
    usage.add(metered);
    const snapshot = await usage.query("codex-api");
    expect(snapshot.billing).toBe("metered");
    expect(snapshot.unsupported).toContain("API key");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("reports metered billing for meteredAccount without throwing", async () => {
    const usage = createUsage();
    usage.add(meteredAccount({ name: "vercel" }));
    const snapshot = await usage.query("vercel");
    expect(snapshot).toMatchObject({
      billing: "metered",
      limits: [],
      name: "vercel",
    });
  });
});
