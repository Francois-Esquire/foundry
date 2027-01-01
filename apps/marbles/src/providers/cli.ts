import type { ProviderModelDefinition, TextGenerator } from "@foundry/models";
import { z } from "zod";
import { SANDBOX_HARNESSES } from "~/host/sandbox/credentials";
import { FIRST_PARTY_DRIVERS } from "~/host/sandbox/drivers";
import { which } from "~/host/which";
import type { CliHarness } from "~/lib/managers/cli-harnesses";
import type { Execution, LocalDriver } from "~/lib/providers/plugins";
import { ENV_NAME } from "~/lib/providers/store";
import { providerInstalled } from "~/providers/installed";

export const BIN = z.strictObject({ binPath: z.string().optional() });
export const credentialReference = z.string().regex(ENV_NAME);
export const ACCOUNT = BIN.extend({
  apiKey: credentialReference.optional(),
  auth: z.literal("subscription").optional(),
});

export function withoutVariables(
  env: Readonly<Record<string, string>>,
  names: readonly string[]
) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !names.includes(name))
  );
}

export type Bin = z.infer<typeof BIN>;

export function cli(
  name: string,
  settings: Bin,
  env: Readonly<Record<string, string>>
) {
  return settings.binPath || which(name, env.PATH || "");
}

export function sandboxOf(
  harness: CliHarness,
  env: Readonly<Record<string, string>>,
  bin: string | null,
  localDriver?: LocalDriver
): Execution {
  return {
    ...(bin === null ? {} : { bin }),
    env,
    harness,
    ...(localDriver === undefined ? {} : { localDriver }),
    sandbox: SANDBOX_HARNESSES[harness],
    sandboxDriver: FIRST_PARTY_DRIVERS[harness],
  };
}

export function createCatalogTextGenerator(
  base: TextGenerator,
  models: readonly ProviderModelDefinition[],
  defaultTextModel?: string,
  beforeCall?: (signal?: AbortSignal) => void | Promise<void>
): TextGenerator {
  const resolveModelId = (requested?: string): string | undefined => {
    if (requested !== undefined) {
      if (
        models.some((row) => row.kind === "text" && row.modelId === requested)
      ) {
        return requested;
      }
      const entry = models.find(
        (row) => row.kind === "text" && row.id === requested
      );
      return entry ? entry.modelId : requested;
    }
    const preferred =
      models.find(
        (row) => row.kind === "text" && row.id === defaultTextModel
      ) ?? models.find((row) => row.kind === "text");
    return preferred?.modelId;
  };
  return {
    generate: async (request) => {
      await beforeCall?.(request.signal);
      const modelId = resolveModelId(request.modelId);
      return await base.generate(
        modelId === undefined ? request : { ...request, modelId }
      );
    },
    generateObject: async (request) => {
      await beforeCall?.(request.signal);
      const modelId = resolveModelId(request.modelId);
      return await base.generateObject(
        modelId === undefined ? request : { ...request, modelId }
      );
    },
  };
}

export function cliUnavailableReason(
  bin: string,
  packageName: string | undefined,
  env: Readonly<Record<string, string>>
): string | undefined {
  const missing: string[] = [];
  if (packageName !== undefined && !providerInstalled(packageName)) {
    missing.push(`${packageName} not installed`);
  }
  if (which(bin, env.PATH || "") === null) {
    missing.push(`${bin} not on PATH`);
  }
  return missing.length > 0 ? missing.join("; ") : undefined;
}
