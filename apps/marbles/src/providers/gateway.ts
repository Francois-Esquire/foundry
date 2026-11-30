import {
  gatewayModels,
  gatewayProvider,
} from "@foundry/models/providers/gateway";
import { direct } from "@foundry/prompts";
import { meteredAccount } from "@foundry/usage";
import { z } from "zod";
import type { ProviderPlugin } from "~/lib/providers/plugins";

const GATEWAY = z.strictObject({
  apiKey: z.string().optional(),
  baseURL: z.string(),
});

function gatewayConfig(
  settings: z.infer<typeof GATEWAY>,
  env: Readonly<Record<string, string>>
) {
  return {
    baseURL: settings.baseURL,
    ...(settings.apiKey && env[settings.apiKey] !== undefined
      ? { apiKey: env[settings.apiKey] }
      : {}),
  };
}

export const gateway: ProviderPlugin<z.infer<typeof GATEWAY>> = {
  catalog: () => [],
  create: ({ defaults, env, id, models, settings }) => ({
    dialect: direct,
    provider: gatewayProvider({
      config: gatewayConfig(settings, env),
      id,
      models: [...models],
      ...(defaults ? { defaults } : {}),
    }),
    usage: meteredAccount({ name: id }),
  }),
  id: "gateway",
  label: "OpenAI-compatible gateway",
  list: ({ env, settings, signal }) =>
    gatewayModels(gatewayConfig(settings, env), { signal }),
  secrets: ["apiKey"],
  settings: GATEWAY,
};

// biome-ignore lint/performance/noBarrelFile: Public provider subpath re-exports its model provider factories.
export {
  gatewayModels,
  gatewayProvider,
} from "@foundry/models/providers/gateway";
