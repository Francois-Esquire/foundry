import { vercelModels, vercelProvider } from "@foundry/models/providers/vercel";
import { direct } from "@foundry/prompts";
import { meteredAccount } from "@foundry/usage";
import { z } from "zod";
import type { ProviderPlugin } from "~/lib/providers/plugins";

const VERCEL = z.object({
  apiKey: z.string(),
  baseURL: z.string().optional(),
});

function vercelConfig(
  settings: z.infer<typeof VERCEL>,
  env: Readonly<Record<string, string>>
) {
  const apiKey = env[settings.apiKey];
  return {
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(settings.baseURL ? { baseURL: settings.baseURL } : {}),
  };
}

export const vercel: ProviderPlugin<z.infer<typeof VERCEL>> = {
  catalog: () => [],
  create: ({ defaults, env, id, models, settings }) => ({
    dialect: direct,
    provider: vercelProvider({
      config: vercelConfig(settings, env),
      id,
      models: [...models],
      ...(defaults ? { defaults } : {}),
    }),
    usage: meteredAccount({ name: id }),
  }),
  detect: ({ env }) =>
    env.AI_GATEWAY_API_KEY === undefined
      ? null
      : { apiKey: "AI_GATEWAY_API_KEY" },
  diagnose: ({ env }) =>
    env.AI_GATEWAY_API_KEY === undefined
      ? "AI_GATEWAY_API_KEY not set"
      : undefined,
  id: "vercel",
  label: "Vercel AI Gateway",
  list: ({ env, settings, signal }) =>
    vercelModels(vercelConfig(settings, env), { signal }),
  secrets: ["apiKey"],
  settings: VERCEL,
};

// biome-ignore lint/performance/noBarrelFile: Public provider subpath re-exports its model provider factories.
export {
  vercelModels,
  vercelProvider,
} from "@foundry/models/providers/vercel";
