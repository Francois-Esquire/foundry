import { vercelModels, vercelProvider } from "@foundry/models/providers/vercel";
import { direct } from "@foundry/prompts";
import { meteredAccount } from "@foundry/usage";
import { z } from "zod";
import { configurableProvider } from "~/lib/providers/plugins";
import { ENV_NAME } from "~/lib/providers/store";
import { credential } from "~/providers/credential";

const VERCEL = z.object({
  apiKey: z.string().regex(ENV_NAME),
  baseURL: z.string().optional(),
});

function vercelConfig(
  settings: z.infer<typeof VERCEL>,
  env: Readonly<Record<string, string>>
) {
  return {
    apiKey: credential(env, settings.apiKey),
    ...(settings.baseURL ? { baseURL: settings.baseURL } : {}),
  };
}

export const vercel = configurableProvider<z.infer<typeof VERCEL>>({
  catalog: () => [],
  create: ({ defaults, env, id, models, settings }) => {
    const provider = vercelProvider({
      config: vercelConfig(settings, env),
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
  list: async ({ env, settings, signal }) =>
    vercelModels(vercelConfig(settings, env), { signal }),
  secrets: ["apiKey"],
  settings: VERCEL,
});

// biome-ignore lint/performance/noBarrelFile: Public provider subpath re-exports its model provider factories.
export {
  vercelModels,
  vercelProvider,
} from "@foundry/models/providers/vercel";
