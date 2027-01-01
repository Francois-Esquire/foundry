import { dirname, join, resolve } from "node:path";
import { FOUNDRY_ROOT_DIR, FOUNDRY_ROOT_ENV } from "@foundry/core/paths";
import { createUsage, type Usage, type UsageOptions } from "@foundry/usage";
import { gateUsage } from "~/lib/usage/gate";
import { layout, resolveMarblesDir, settingsPath } from "~/paths";
import {
  isUsageAccessAllowed,
  loadSettings,
  readUsageAccessSetting,
} from "~/storage/settings";

export interface UsageAccessOptions {
  readonly databaseFile?: string;
  readonly dataDir?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
  readonly marblesDir?: string;
  readonly root: string;
  readonly workspaceId: string;
}

function machineUsageMarblesDir(
  options: Pick<UsageAccessOptions, "environment" | "home">
): string {
  const baseDir =
    options.environment?.[FOUNDRY_ROOT_ENV] ||
    process.env[FOUNDRY_ROOT_ENV] ||
    (options.home === undefined
      ? undefined
      : join(options.home, FOUNDRY_ROOT_DIR));
  return layout({
    ...(baseDir === undefined ? {} : { baseDir }),
    ...(options.environment === undefined ? {} : { env: options.environment }),
  }).marblesDir;
}

function derivedUsageMarblesDir(
  options: Pick<
    UsageAccessOptions,
    "databaseFile" | "dataDir" | "environment" | "root" | "workspaceId"
  >
): string | undefined {
  if (options.dataDir !== undefined) {
    return resolveMarblesDir(
      options.dataDir,
      options.root,
      options.workspaceId,
      options.environment
    );
  }
  if (
    options.databaseFile !== undefined &&
    options.databaseFile !== ":memory:"
  ) {
    return dirname(resolve(options.databaseFile));
  }
  return undefined;
}

function isUsageAccessAllowedForOptions(options: UsageAccessOptions): boolean {
  if (options.marblesDir !== undefined) {
    return isUsageAccessAllowed(
      loadSettings(settingsPath(resolve(options.marblesDir)))
    );
  }
  const derived = derivedUsageMarblesDir(options);
  if (derived !== undefined) {
    const decision = readUsageAccessSetting(derived);
    if (decision !== "unset") {
      return decision === "allowed";
    }
  }
  const engineMachineDir = machineUsageMarblesDir(options);
  const engineDecision = readUsageAccessSetting(engineMachineDir);
  if (engineDecision !== "unset") {
    return engineDecision === "allowed";
  }
  const defaultMachineDir = layout().marblesDir;
  if (resolve(engineMachineDir) !== resolve(defaultMachineDir)) {
    return isUsageAccessAllowed(loadSettings(settingsPath(defaultMachineDir)));
  }
  return isUsageAccessAllowed(loadSettings(settingsPath(engineMachineDir)));
}

export function createGatedUsage(
  options: UsageAccessOptions & { readonly catalog?: UsageOptions["catalog"] }
): Usage {
  const rawUsage = createUsage(
    options.catalog === undefined ? {} : { catalog: options.catalog }
  );
  return gateUsage(rawUsage, () => isUsageAccessAllowedForOptions(options));
}
