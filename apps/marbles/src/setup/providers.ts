import { Models } from "@foundry/models";
import { loadSettings } from "~/cli/settings";
import { providerStoreAt } from "~/database/open";
import {
  foundryRootFrom,
  hasClaudeSandboxLogin,
} from "~/host/claude-sandbox-auth";
import { environmentSnapshot } from "~/host/environment";
import { ProviderConfiguration, proposeProviders } from "~/lib/providers";
import type {
  ProviderPlugin,
  ProviderWorkspace,
} from "~/lib/providers/plugins";
import {
  ConfigurationError,
  type ProviderEntryRecord,
} from "~/lib/providers/store";
import { settingsPath } from "~/paths";
import { DEFAULT_PROVIDERS, unavailableReason } from "~/providers/defaults";
import {
  type ProvidersSetupState,
  type SetupDetectedProvider,
  type SetupProviderItem,
  type SetupScope,
  type SetupUnavailableProvider,
  toProviderScope,
} from "~/setup/types";

export interface ProviderInspectOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly marblesDir: string;
  readonly plugins?: readonly ProviderPlugin[];
  readonly workspace?: ProviderWorkspace;
  readonly workspacesDir?: string;
}

function labelFor(
  plugins: readonly ProviderPlugin[],
  pluginId: string,
  fallback: string
): string {
  return (
    plugins.find((candidate) => candidate.id === pluginId)?.label ?? fallback
  );
}

async function resolveBuiltinPlugin(
  id: string,
  plugins: readonly ProviderPlugin[]
): Promise<ProviderPlugin | undefined> {
  const existing = plugins.find((plugin) => plugin.id === id);
  if (existing !== undefined) {
    return existing;
  }
  if (id === "gateway") {
    return (await import("~/providers/gateway")).gateway;
  }
  if (id === "vercel") {
    return (await import("~/providers/vercel")).vercel;
  }
  return undefined;
}

function createConfiguration(options: {
  readonly env?: Readonly<Record<string, string>>;
  readonly marblesDir: string;
  readonly plugins?: readonly ProviderPlugin[];
  readonly workspace?: ProviderWorkspace;
}): ProviderConfiguration {
  const environment = options.env ?? environmentSnapshot();
  return new ProviderConfiguration({
    environment,
    liveEnv: () => options.env ?? process.env,
    models: new Models(),
    plugins: options.plugins ?? DEFAULT_PROVIDERS,
    store: providerStoreAt(options.marblesDir),
    ...(options.workspace ? { workspace: options.workspace } : {}),
  });
}

export async function inspectProviderSetup(
  options: ProviderInspectOptions
): Promise<ProvidersSetupState> {
  const plugins = options.plugins ?? DEFAULT_PROVIDERS;
  const environment = options.env ?? environmentSnapshot();
  const kept = await providerStoreAt(options.marblesDir).read();
  const loadedSettings = loadSettings(settingsPath(options.marblesDir));

  const foundryRoot = foundryRootFrom({ marblesDir: options.marblesDir });
  const machineEntries = kept.machine?.providers ?? [];
  const global: SetupProviderItem[] = machineEntries.map((entry) => ({
    ...(entry.default === undefined ? {} : { default: entry.default }),
    enabled: entry.enabled,
    id: entry.id,
    label: labelFor(plugins, entry.plugin, entry.id),
    plugin: entry.plugin,
    ...(entry.plugin === "claude-code"
      ? { sandboxSignedIn: hasClaudeSandboxLogin(foundryRoot, entry.id) }
      : {}),
    scope: "global",
  }));

  const workspaceEntries =
    options.workspace === undefined
      ? []
      : (kept.workspace(options.workspace.id)?.providers ?? []);
  const local: SetupProviderItem[] = workspaceEntries.map((entry) => ({
    ...(entry.default === undefined ? {} : { default: entry.default }),
    enabled: entry.enabled,
    id: entry.id,
    label: labelFor(plugins, entry.plugin, entry.id),
    plugin: entry.plugin,
    ...(entry.plugin === "claude-code"
      ? { sandboxSignedIn: hasClaudeSandboxLogin(foundryRoot, entry.id) }
      : {}),
    scope: "local",
    ...(options.workspace === undefined
      ? {}
      : { workspace: options.workspace.id }),
  }));

  const localIds = new Set(local.map((entry) => entry.id));
  const proposals = proposeProviders(kept, plugins, environment);
  const detected: SetupDetectedProvider[] = proposals
    .filter((proposal) => !localIds.has(proposal.id))
    .map((proposal) => ({
      id: proposal.id,
      label: labelFor(plugins, proposal.plugin, proposal.plugin),
      plugin: proposal.plugin,
      ...(proposal.plugin === "claude-code"
        ? { sandboxSignedIn: hasClaudeSandboxLogin(foundryRoot, proposal.id) }
        : {}),
      scope: proposal.scope === "workspace" ? "local" : "global",
      ...(proposal.settings === undefined
        ? {}
        : { settings: proposal.settings }),
      ...(proposal.taken === undefined ? {} : { taken: proposal.taken }),
    }));

  const accountedPlugins = new Set([
    ...global.map((entry) => entry.plugin),
    ...local.map((entry) => entry.plugin),
    ...proposals.map((entry) => entry.plugin),
  ]);
  const unavailable: SetupUnavailableProvider[] = plugins
    .filter((plugin) => !accountedPlugins.has(plugin.id))
    .map((plugin) => ({
      id: plugin.id,
      label: plugin.label,
      reason: unavailableReason(plugin, environment),
    }));

  const hasLocalActive = local.some((entry) => entry.enabled);
  const hasGlobalActive = global.some((entry) => entry.enabled);
  const hasActiveProvider = hasLocalActive || hasGlobalActive;
  let activeScope: "global" | "local" | "none" = "none";
  if (hasLocalActive) {
    activeScope = "local";
  } else if (hasGlobalActive) {
    activeScope = "global";
  }

  const configured =
    kept.machine !== undefined ||
    (options.workspace !== undefined &&
      kept.workspace(options.workspace.id) !== undefined);
  const dismissedOffers = loadedSettings.settings.dismissedProviderOffers ?? [];
  const setupComplete = loadedSettings.settings.providerSetupComplete === true;
  const hasUnreviewedDetected = detected.some(
    (entry) => entry.taken === undefined && !dismissedOffers.includes(entry.id)
  );

  const enabledClaude = [...local, ...global].filter(
    (entry) => entry.enabled && entry.plugin === "claude-code"
  );
  const claudeSandboxSignedIn =
    enabledClaude.length > 0
      ? enabledClaude.every((entry) => entry.sandboxSignedIn === true)
      : hasClaudeSandboxLogin(foundryRoot);

  return {
    activeScope,
    claudeSandboxSignedIn,
    configured,
    detected,
    dismissedOffers,
    global,
    hasActiveProvider,
    hasUnreviewedDetected,
    local,
    setupComplete,
    unavailable,
  };
}

export interface ApplyDetectedProvidersOptions extends ProviderInspectOptions {
  readonly ids?: readonly string[];
  readonly scope: SetupScope;
}

export interface ApplyDetectedProvidersResult {
  readonly added: readonly string[];
  readonly conflict: boolean;
  readonly message: string;
  readonly scope: SetupScope;
}

function filterProposalsForScope(
  proposals: ReturnType<ProviderConfiguration["propose"]>,
  scope: SetupScope,
  existingLocalIds: ReadonlySet<string>,
  filterIds: ReadonlySet<string> | undefined
) {
  return proposals.filter((entry) => {
    if (filterIds !== undefined && !filterIds.has(entry.id)) {
      return false;
    }
    if (scope === "global") {
      return entry.scope === "machine" && entry.taken === undefined;
    }
    return !existingLocalIds.has(entry.id);
  });
}

function conflictMessage(
  added: readonly string[],
  errorMessage: string
): string {
  return added.length > 0
    ? `Saved ${added.join(", ")}, but could not save remaining providers: ${errorMessage}.`
    : `Nothing saved: ${errorMessage}.`;
}

export async function applyDetectedProviders(
  options: ApplyDetectedProvidersOptions
): Promise<ApplyDetectedProvidersResult> {
  const { scope } = options;
  if (scope === "local" && options.workspace === undefined) {
    throw new ConfigurationError(
      "PROVIDER_ENTRY_INVALID",
      "Local provider scope requires a workspace."
    );
  }
  const configuration = createConfiguration(options);
  try {
    await configuration.read();
    const kept = await providerStoreAt(options.marblesDir).read();
    const existingLocalIds = new Set(
      options.workspace === undefined
        ? []
        : (kept.workspace(options.workspace.id)?.providers ?? []).map(
            (entry) => entry.id
          )
    );
    const filterIds = options.ids ? new Set(options.ids) : undefined;
    const candidates = filterProposalsForScope(
      configuration.propose(),
      scope,
      existingLocalIds,
      filterIds
    );

    if (candidates.length === 0) {
      return {
        added: [],
        conflict: false,
        message:
          scope === "global"
            ? "No new detected providers to add globally."
            : "No new detected providers to add for this workspace.",
        scope,
      };
    }

    const added: string[] = [];
    const targetScope = toProviderScope(scope);
    try {
      if (scope === "global" && kept.machine === undefined) {
        const initialized = await configuration.initialize(
          candidates.map(({ scope: _, taken: __, ...entry }) => entry)
        );
        if (!initialized) {
          return {
            added: [],
            conflict: false,
            message:
              "Providers were configured meanwhile, so those were kept and nothing was saved.",
            scope,
          };
        }
        added.push(...candidates.map((entry) => entry.id));
        return {
          added,
          conflict: false,
          message: `Saved ${added.join(", ")} globally for every workspace.`,
          scope,
        };
      }

      for (const { scope: _, taken: __, ...entry } of candidates) {
        await configuration.add(entry, { scope: targetScope });
        added.push(entry.id);
      }
      return {
        added,
        conflict: false,
        message:
          scope === "global"
            ? `Saved ${added.join(", ")} globally for every workspace.`
            : `Saved ${added.join(", ")} for this workspace.`,
        scope,
      };
    } catch (error) {
      if (
        error instanceof ConfigurationError &&
        error.code === "PROVIDER_ID_TAKEN"
      ) {
        return {
          added,
          conflict: true,
          message: conflictMessage(added, error.message),
          scope,
        };
      }
      throw error;
    }
  } finally {
    await configuration.dispose();
  }
}

export interface ToggleSetupProviderOptions extends ProviderInspectOptions {
  readonly enabled: boolean;
  readonly id: string;
  readonly scope: SetupScope;
}

export interface ToggleSetupProviderResult {
  readonly enabled: boolean;
  readonly id: string;
  readonly message: string;
  readonly scope: SetupScope;
}

function hasProviderInScope(
  kept: Awaited<ReturnType<ReturnType<typeof providerStoreAt>["read"]>>,
  options: ToggleSetupProviderOptions
): boolean {
  if (options.scope === "global") {
    return (
      kept.machine?.providers.some((entry) => entry.id === options.id) ?? false
    );
  }
  return (
    options.workspace !== undefined &&
    (kept
      .workspace(options.workspace.id)
      ?.providers.some((entry) => entry.id === options.id) ??
      false)
  );
}

export async function toggleSetupProvider(
  options: ToggleSetupProviderOptions
): Promise<ToggleSetupProviderResult> {
  if (options.scope === "local" && options.workspace === undefined) {
    throw new ConfigurationError(
      "PROVIDER_ENTRY_INVALID",
      "Local provider scope requires a workspace."
    );
  }
  // Scope configuration strictly to the requested scope so dual-scoped IDs edit the right entry.
  const configuration = createConfiguration({
    ...(options.env === undefined ? {} : { env: options.env }),
    marblesDir: options.marblesDir,
    ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
    ...(options.scope === "local" && options.workspace !== undefined
      ? { workspace: options.workspace }
      : {}),
  });
  try {
    await configuration.read();
    const kept = await providerStoreAt(options.marblesDir).read();
    if (hasProviderInScope(kept, options)) {
      if (options.enabled) {
        await configuration.enable(options.id);
      } else {
        await configuration.disable(options.id);
      }
      return {
        enabled: options.enabled,
        id: options.id,
        message: `${options.enabled ? "Enabled" : "Disabled"} ${options.id} (${options.scope}).`,
        scope: options.scope,
      };
    }

    if (!options.enabled) {
      return {
        enabled: false,
        id: options.id,
        message: `${options.id} is not configured at ${options.scope} scope.`,
        scope: options.scope,
      };
    }

    const proposal = configuration
      .propose()
      .find((entry) => entry.id === options.id);
    if (proposal === undefined) {
      throw new ConfigurationError(
        "PROVIDER_ENTRY_INVALID",
        `Provider "${options.id}" is not configured or detected on this machine.`
      );
    }
    const { scope: _, taken: __, ...record } = proposal;
    const targetScope = toProviderScope(options.scope);
    if (options.scope === "global" && kept.machine === undefined) {
      const initialized = await configuration.initialize([record]);
      if (!initialized) {
        return {
          enabled: false,
          id: options.id,
          message:
            "Providers were configured meanwhile, so those were kept and nothing was saved.",
          scope: options.scope,
        };
      }
    } else {
      await configuration.add(record, { scope: targetScope });
    }
    return {
      enabled: true,
      id: options.id,
      message: `Added ${options.id} (${options.scope}).`,
      scope: options.scope,
    };
  } finally {
    await configuration.dispose();
  }
}

export interface ConfigureSetupProviderOptions extends ProviderInspectOptions {
  readonly record: ProviderEntryRecord;
  readonly replaceSettings?: boolean;
  readonly scope: SetupScope;
}

async function upsertWorkspaceProvider(
  configuration: ProviderConfiguration,
  existing: ProviderEntryRecord | undefined,
  record: ProviderEntryRecord,
  replaceSettings: boolean
): Promise<void> {
  if (existing === undefined) {
    await configuration.add(record, { scope: "workspace" });
    return;
  }
  const mergedSettings = replaceSettings
    ? record.settings
    : { ...existing.settings, ...record.settings };
  await configuration.update(record.id, {
    ...(record.default === undefined ? {} : { default: record.default }),
    ...(record.defaults === undefined ? {} : { defaults: record.defaults }),
    ...(mergedSettings === undefined ? {} : { settings: mergedSettings }),
  });
  if (record.enabled !== existing.enabled) {
    if (record.enabled) {
      await configuration.enable(record.id);
    } else {
      await configuration.disable(record.id);
    }
  }
}

export async function configureSetupProvider(
  options: ConfigureSetupProviderOptions
): Promise<{
  readonly id: string;
  readonly message: string;
  readonly plugin: string;
  readonly scope: SetupScope;
}> {
  const basePlugins = options.plugins ?? DEFAULT_PROVIDERS;
  const resolved = await resolveBuiltinPlugin(
    options.record.plugin,
    basePlugins
  );
  const plugins =
    resolved && !basePlugins.some((plugin) => plugin.id === resolved.id)
      ? [...basePlugins, resolved]
      : basePlugins;

  const configuration = createConfiguration({
    ...options,
    plugins,
  });
  try {
    await configuration.read();
    if (options.scope === "global") {
      await configuration.configureMachine(options.record, {
        replaceSettings: options.replaceSettings ?? false,
      });
      return {
        id: options.record.id,
        message: `Saved ${options.record.plugin} instance "${options.record.id}" globally.`,
        plugin: options.record.plugin,
        scope: "global",
      };
    }
    if (options.workspace === undefined) {
      throw new ConfigurationError(
        "PROVIDER_ENTRY_INVALID",
        "Local provider scope requires a workspace."
      );
    }
    const kept = await providerStoreAt(options.marblesDir).read();
    const existing = kept
      .workspace(options.workspace.id)
      ?.providers.find((entry) => entry.id === options.record.id);
    await upsertWorkspaceProvider(
      configuration,
      existing,
      options.record,
      options.replaceSettings ?? false
    );
    return {
      id: options.record.id,
      message: `Saved ${options.record.plugin} instance "${options.record.id}" for this workspace.`,
      plugin: options.record.plugin,
      scope: "local",
    };
  } finally {
    await configuration.dispose();
  }
}

export async function removeSetupProvider(
  options: ProviderInspectOptions & { readonly id: string }
): Promise<{ readonly id: string; readonly message: string }> {
  const configuration = createConfiguration(options);
  try {
    await configuration.read();
    await configuration.remove(options.id);
    return {
      id: options.id,
      message: `Removed provider "${options.id}".`,
    };
  } finally {
    await configuration.dispose();
  }
}
