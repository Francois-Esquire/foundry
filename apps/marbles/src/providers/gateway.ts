import {
  gatewayModels,
  gatewayProvider,
} from "@foundry/models/providers/gateway";
import { direct } from "@foundry/prompts";
import { meteredAccount } from "@foundry/usage";
import { z } from "zod";
import { configurableProvider } from "~/lib/providers/plugins";
import { ENV_NAME } from "~/lib/providers/store";
import { credential, optionalCredential } from "~/providers/credential";

const GATEWAY = z.strictObject({
  apiKey: z.string().regex(ENV_NAME).optional(),
  baseURL: z.string(),
});

function gatewayConfig(baseURL: string, apiKey?: string) {
  return { baseURL, ...(apiKey ? { apiKey } : {}) };
}

export const gateway = configurableProvider<z.infer<typeof GATEWAY>>({
  catalog: () => [],
  create: ({ defaults, env, id, models, settings }) => {
    const provider = gatewayProvider({
      config: gatewayConfig(
        settings.baseURL,
        settings.apiKey && optionalCredential(env, settings.apiKey)
      ),
      id,
      models: [...models],
      ...(defaults ? { defaults } : {}),
    });
    return {
      dialect: direct,
      provider,
      ...(provider.textGenerator
        ? { textGenerator: provider.textGenerator }
        : {}),
      usage: meteredAccount({ name: id }),
    };
  },
  id: "gateway",
  label: "OpenAI-compatible gateway",
  list: async ({ env, settings, signal }) =>
    gatewayModels(
      gatewayConfig(
        settings.baseURL,
        settings.apiKey && credential(env, settings.apiKey)
      ),
      { signal }
    ),
  secrets: ["apiKey"],
  settings: GATEWAY,
});

// biome-ignore lint/performance/noBarrelFile: Public provider subpath re-exports its model provider factories.
export {
  gatewayModels,
  gatewayProvider,
} from "@foundry/models/providers/gateway";
