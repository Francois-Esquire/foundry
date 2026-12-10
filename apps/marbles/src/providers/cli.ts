import { z } from "zod";
import { FIRST_PARTY_DRIVERS } from "~/host/guest/drivers";
import { which } from "~/host/which";
import type { CliHarness } from "~/lib/managers/cli-harnesses";
import { CLI_HARNESSES } from "~/lib/managers/cli-harnesses";
import type { Execution } from "~/lib/providers/plugins";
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

export function guestOf(
  harness: CliHarness,
  env: Readonly<Record<string, string>>,
  bin: string | null
): Execution {
  return {
    ...(bin === null ? {} : { bin }),
    driver: FIRST_PARTY_DRIVERS[harness],
    env,
    guest: CLI_HARNESSES[harness],
    harness,
  };
}

export function cliUnavailableReason(
  bin: string,
  packageName: string,
  env: Readonly<Record<string, string>>
): string | undefined {
  const missing: string[] = [];
  if (!providerInstalled(packageName)) {
    missing.push(`${packageName} not installed`);
  }
  if (which(bin, env.PATH || "") === null) {
    missing.push(`${bin} not on PATH`);
  }
  return missing.length > 0 ? missing.join("; ") : undefined;
}
