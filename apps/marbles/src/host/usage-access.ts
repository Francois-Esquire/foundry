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
} from "~/state/settings";
import { defaultStateRoot } from "~/state/workspace";

export interface UsageAccessOptions {
  readonly databaseFile?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
  readonly root: string;
  readonly stateDir?: string;
  readonly stateRoot?: string;
  readonly workspaceId: string;
}

function machineUsageStateRoot(
  options: Pick<UsageAccessOptions, "environment" | "home">
): string {
  const foundryHome =
    options.environment?.[FOUNDRY_ROOT_ENV] ||
    process.env[FOUNDRY_ROOT_ENV] ||
    (options.home === undefined
      ? undefined
      : join(options.home, FOUNDRY_ROOT_DIR));
  return layout(foundryHome === undefined ? {} : { home: foundryHome }).state;
}

function derivedUsageStateRoot(
  options: Pick<
    UsageAccessOptions,
    "databaseFile" | "root" | "stateDir" | "workspaceId"
  >
): string | undefined {
  if (options.stateDir !== undefined) {
    return defaultStateRoot(
      options.stateDir,
      options.root,
      options.workspaceId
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
  if (options.stateRoot !== undefined) {
    return isUsageAccessAllowed(
      loadSettings(settingsPath(resolve(options.stateRoot)))
    );
  }
  const derived = derivedUsageStateRoot(options);
  if (derived !== undefined) {
    const decision = readUsageAccessSetting(derived);
    if (decision !== "unset") {
      return decision === "allowed";
    }
  }
  const engineMachineRoot = machineUsageStateRoot(options);
  const engineDecision = readUsageAccessSetting(engineMachineRoot);
  if (engineDecision !== "unset") {
    return engineDecision === "allowed";
  }
  const defaultMachineRoot = layout().state;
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
