import { dirname, join, resolve } from "node:path";
import { FOUNDRY_ROOT_DIR, FOUNDRY_ROOT_ENV } from "@foundry/core/paths";
import { createUsage, type Usage, type UsageOptions } from "@foundry/usage";
import { layout } from "~/layout";
import { gateUsage } from "~/lib/usage/gate";
import {
  isUsageAccessAllowed,
  loadSettings,
  readUsageAccessSetting,
  settingsPath,
} from "~/storage/settings";
import { resolveRootDir } from "~/storage/workspace";

export interface UsageAccessOptions {
  readonly databaseFile?: string;
  readonly dataDir?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
  readonly root: string;
  readonly rootDir?: string;
  readonly workspaceId: string;
}

function machineUsageRootDir(
  options: Pick<UsageAccessOptions, "environment" | "home">
): string {
  const baseDir =
    options.environment?.[FOUNDRY_ROOT_ENV] ||
    process.env[FOUNDRY_ROOT_ENV] ||
    (options.home === undefined
      ? undefined
      : join(options.home, FOUNDRY_ROOT_DIR));
  return layout(baseDir === undefined ? {} : { baseDir }).rootDir;
}

function derivedUsageRootDir(
  options: Pick<
    UsageAccessOptions,
    "databaseFile" | "dataDir" | "root" | "workspaceId"
  >
): string | undefined {
  if (options.dataDir !== undefined) {
    return resolveRootDir(options.dataDir, options.root, options.workspaceId);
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
  if (options.rootDir !== undefined) {
    return isUsageAccessAllowed(
      loadSettings(settingsPath(resolve(options.rootDir)))
    );
  }
  const derived = derivedUsageRootDir(options);
  if (derived !== undefined) {
    const decision = readUsageAccessSetting(derived);
    if (decision !== "unset") {
      return decision === "allowed";
    }
  }
  const engineMachineRoot = machineUsageRootDir(options);
  const engineDecision = readUsageAccessSetting(engineMachineRoot);
  if (engineDecision !== "unset") {
    return engineDecision === "allowed";
  }
  const defaultMachineRoot = layout().rootDir;
  if (resolve(engineMachineRoot) !== resolve(defaultMachineRoot)) {
    return isUsageAccessAllowed(loadSettings(settingsPath(defaultMachineRoot)));
  }
  return isUsageAccessAllowed(loadSettings(settingsPath(engineMachineRoot)));
}

export function createGatedUsage(
  options: UsageAccessOptions & { readonly catalog?: UsageOptions["catalog"] }
): Usage {
  const rawUsage = createUsage(
    options.catalog === undefined ? {} : { catalog: options.catalog }
  );
  return gateUsage(rawUsage, () => isUsageAccessAllowedForOptions(options));
}
