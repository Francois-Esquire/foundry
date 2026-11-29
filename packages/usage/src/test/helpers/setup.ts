import {
  type ModelsDevCatalog,
  modelsDevCatalog,
} from "@foundry/usage/pricing";

export const MODELS_DEV_PAYLOAD = {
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
};

export const TEST_CATALOG: ModelsDevCatalog =
  modelsDevCatalog(MODELS_DEV_PAYLOAD) ?? {};
