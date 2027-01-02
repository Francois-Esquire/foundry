import { Models } from "@foundry/models";
import {
  clearClaudeSandboxLogin,
  foundryRootFrom,
  hasClaudeSandboxLogin,
} from "~/host/claude-sandbox-auth";
import { environmentSnapshot } from "~/host/environment";
import type { Proposal } from "~/lib/providers";
import { ProviderConfiguration, proposeProviders } from "~/lib/providers";
import type {
  ProviderPlugin,
  ProviderScope,
  ProviderWorkspace,
} from "~/lib/providers/plugins";
import {
  ConfigurationError,
  type ProviderEntryRecord,
} from "~/lib/providers/store";
import type {
  ProviderSettingAction,
  ProviderSettingSnapshot,
} from "~/model/settings";
import { DEFAULT_PROVIDERS, unavailableReason } from "~/providers/defaults";
import { providerStoreAt } from "~/storage/providers";
import { type HostOptions, openWorkspace } from "~/workspace/open";

interface ConfiguredProviderSummary {
  readonly enabled: boolean;
  readonly id: string;
  readonly label?: string;
  readonly plugin: string;
  readonly sandboxSignedIn?: boolean;
  readonly scope: ProviderScope;
  readonly workspace?: string;
}

interface DetectedProviderSummary {
  readonly id: string;
  readonly label: string;
  readonly plugin: string;
  readonly scope: ProviderScope;
  readonly taken?: string;
}

interface UnavailableProviderSummary {
  readonly id: string;
  readonly label: string;
  readonly reason: string;
}

export interface ProvidersReport {
  readonly configured: readonly ConfiguredProviderSummary[];
  readonly detected: readonly DetectedProviderSummary[];
  readonly unavailable: readonly UnavailableProviderSummary[];
}

export interface ProviderToggleResult {
  readonly enabled: boolean;
  readonly id: string;
  readonly plugin: string;
  readonly scope: ProviderScope;
}

interface DiscoveryOptions {
  readonly marblesDir: string;
  readonly plugins?: readonly ProviderPlugin[];
  readonly recheck?: boolean;
  readonly workspace?: ProviderWorkspace;
}

interface ProviderSetupOptions extends DiscoveryOptions {
  readonly confirm: (question: string) => Promise<boolean>;
  readonly print: (line: string) => void;
}

interface ProviderSettingsOptions {
  readonly marblesDir: string;
  readonly plugins?: readonly ProviderPlugin[];
}

function pluginLabel(
  plugins: readonly ProviderPlugin[],
  pluginId: string,
  fallback: string
): string {
  return (
    plugins.find((candidate) => candidate.id === pluginId)?.label ?? fallback
  );
}

function configurationFor(options: DiscoveryOptions) {
  return new ProviderConfiguration({
    environment: environmentSnapshot(),
    liveEnv: () => process.env,
    models: new Models(),
    plugins: options.plugins ?? DEFAULT_PROVIDERS,
    store: providerStoreAt(options.marblesDir),
    ...(options.workspace ? { workspace: options.workspace } : {}),
  });
}

async function builtinProvider(id: string) {
  if (id === "gateway") {
    return (await import("~/providers/gateway")).gateway;
  }
  if (id === "vercel") {
    return (await import("~/providers/vercel")).vercel;
  }
  return DEFAULT_PROVIDERS.find((plugin) => plugin.id === id);
}

export async function configureMachineProvider(
  flags: HostOptions,
  record: ProviderEntryRecord,
  print: (line: string) => void,
  options: { readonly replaceSettings: boolean }
): Promise<void> {
  const builtin = await builtinProvider(record.plugin);
  let configuration: ProviderConfiguration;
  if (builtin) {
    configuration = configurationFor({
      marblesDir: flags.marblesDir,
      plugins: [builtin],
    });
  } else {
    const opened = await openWorkspace(flags, { print });
    const budgets = [...opened.catalog.budgets.values()].map((item) => ({
      account: item.materialize(opened.environment),
      providers: item.providers,
    }));
    configuration = new ProviderConfiguration({
      ...(budgets.length > 0 ? { budgets } : {}),
      declared: opened.catalog.providerEntries,
      environment: opened.environment,
      liveEnv: () => process.env,
      models: new Models(),
      plugins: [...opened.catalog.providers.values()],
      store: providerStoreAt(flags.marblesDir),
      workspace: opened.workspace,
    });
  }
  try {
    await configuration.configureMachine(record, options);
  } finally {
    await configuration.dispose();
  }
}

export async function inspectProviders(options: {
  readonly marblesDir: string;
  readonly plugins?: readonly ProviderPlugin[];
}): Promise<ProvidersReport> {
  const plugins = options.plugins ?? DEFAULT_PROVIDERS;
  const environment = environmentSnapshot();
  const kept = await providerStoreAt(options.marblesDir).read();
  const foundryRoot = foundryRootFrom({ marblesDir: options.marblesDir });
  const labelOf = (pluginId: string) =>
    plugins.find((candidate) => candidate.id === pluginId)?.label;
  const machineProviders = kept.machine?.providers ?? [];
  const configured: ConfiguredProviderSummary[] = [
    ...machineProviders.map((entry) => {
      const label = labelOf(entry.plugin);
      return {
        enabled: entry.enabled,
        id: entry.id,
        ...(label === undefined ? {} : { label }),
        plugin: entry.plugin,
        ...(entry.plugin === "claude-code"
          ? { sandboxSignedIn: hasClaudeSandboxLogin(foundryRoot, entry.id) }
          : {}),
        scope: "machine" as const,
      };
    }),
    ...kept.workspaces.flatMap((workspaceId) =>
      (kept.workspace(workspaceId)?.providers ?? []).map((entry) => {
        const label = labelOf(entry.plugin);
        return {
          enabled: entry.enabled,
          id: entry.id,
          ...(label === undefined ? {} : { label }),
          plugin: entry.plugin,
          ...(entry.plugin === "claude-code"
            ? {
                sandboxSignedIn: hasClaudeSandboxLogin(foundryRoot, entry.id),
              }
            : {}),
          scope: "workspace" as const,
          workspace: workspaceId,
        };
      })
    ),
  ];
  const proposals = proposeProviders(kept, plugins, environment);
  const detected: DetectedProviderSummary[] = proposals
    .filter((entry) => entry.scope === "machine")
    .map((entry) => ({
      id: entry.id,
      label: labelOf(entry.plugin) ?? entry.plugin,
      plugin: entry.plugin,
      scope: entry.scope,
      ...(entry.taken === undefined ? {} : { taken: entry.taken }),
    }));
  const accountedPlugins = new Set([
    ...configured.map((entry) => entry.plugin),
    ...proposals.map((entry) => entry.plugin),
  ]);
  const unavailable: UnavailableProviderSummary[] = plugins
    .filter((plugin) => !accountedPlugins.has(plugin.id))
    .map((plugin) => ({
      id: plugin.id,
      label: plugin.label,
      reason: unavailableReason(plugin, environment),
    }));
  return { configured, detected, unavailable };
}

export async function setProviderEnabled(options: {
  readonly enabled: boolean;
  readonly id: string;
  readonly marblesDir: string;
  readonly plugins?: readonly ProviderPlugin[];
}): Promise<ProviderToggleResult> {
  const plugins = options.plugins ?? DEFAULT_PROVIDERS;
  const store = providerStoreAt(options.marblesDir);
  const configuration = new ProviderConfiguration({
    environment: environmentSnapshot(),
    liveEnv: () => process.env,
    models: new Models(),
    plugins,
    store,
  });
  try {
    await configuration.read();
    const kept = await store.read();
    const existing = kept.machine?.providers.find(
      (entry) => entry.id === options.id
    );
    if (existing === undefined) {
      const workspaceOwner = kept.workspaces.find((workspaceId) =>
        kept
          .workspace(workspaceId)
          ?.providers.some((entry) => entry.id === options.id)
      );
      if (workspaceOwner !== undefined) {
        throw new ConfigurationError(
          "PROVIDER_ENTRY_INVALID",
          `provider "${options.id}" is configured for workspace ${workspaceOwner}; only machine-wide providers can be toggled here`
        );
      }
      throw new ConfigurationError(
        "PROVIDER_ENTRY_INVALID",
        `provider "${options.id}" is not configured; run marbles providers setup --yes (or marbles providers to inspect detected providers)`
      );
    }
    if (options.enabled) {
      await configuration.enable(options.id);
    } else {
      await configuration.disable(options.id);
    }
    return {
      enabled: options.enabled,
      id: existing.id,
      plugin: existing.plugin,
      scope: "machine",
    };
  } finally {
    await configuration.dispose();
  }
}

export async function loadProviderSettings(
  options: ProviderSettingsOptions
): Promise<readonly ProviderSettingSnapshot[]> {
  const plugins = options.plugins ?? DEFAULT_PROVIDERS;
  const store = providerStoreAt(options.marblesDir);
  const configuration = new ProviderConfiguration({
    environment: environmentSnapshot(),
    liveEnv: () => process.env,
    models: new Models(),
    plugins,
    store,
  });
  try {
    await configuration.read();
    const machineProviders = (await store.read()).machine?.providers ?? [];
    const configuredIds = new Set(machineProviders.map((entry) => entry.id));
    const foundryRoot = foundryRootFrom({ marblesDir: options.marblesDir });
    const configured: ProviderSettingSnapshot[] = machineProviders.map(
      (entry) => ({
        enabled: entry.enabled,
        id: entry.id,
        label: pluginLabel(plugins, entry.plugin, entry.id),
        plugin: entry.plugin,
        ...(entry.plugin === "claude-code"
          ? { sandboxSignedIn: hasClaudeSandboxLogin(foundryRoot, entry.id) }
          : {}),
        status: "configured",
      })
    );
    const detected: ProviderSettingSnapshot[] = configuration
      .propose()
      .filter(
        (entry) =>
          entry.scope === "machine" &&
          entry.taken === undefined &&
          !configuredIds.has(entry.id)
      )
      .map((entry) => ({
        enabled: false,
        id: entry.id,
        label: pluginLabel(plugins, entry.plugin, entry.id),
        plugin: entry.plugin,
        ...(entry.plugin === "claude-code"
          ? { sandboxSignedIn: hasClaudeSandboxLogin(foundryRoot, entry.id) }
          : {}),
        status: "detected",
      }));
    return [...configured, ...detected];
  } finally {
    await configuration.dispose();
  }
}

export async function applyProviderSettingAction(
  options: ProviderSettingsOptions & {
    readonly action: ProviderSettingAction;
  }
): Promise<string> {
  const { action, marblesDir } = options;
  const plugins = options.plugins ?? DEFAULT_PROVIDERS;
  if (action.kind === "setup-detected") {
    const setup = await discoverProviderSetup({
      marblesDir,
      plugins,
      recheck: true,
    });
    if (setup.offered.length === 0) {
      return "no detected providers to add";
    }
    const result = await setup.save();
    if (result.conflict) {
      throw new Error(result.message);
    }
    return result.message;
  }
  if (action.kind === "sandbox-logout") {
    const foundryRoot = foundryRootFrom({ marblesDir });
    const cleared = await clearClaudeSandboxLogin(foundryRoot, action.id);
    return cleared
      ? `cleared sandbox sign-in for ${action.id}`
      : `${action.id} was not signed in for sandboxes`;
  }
  if (action.kind === "sandbox-login") {
    return `sign-in for ${action.id} requires the interactive dialog`;
  }
  const configuration = new ProviderConfiguration({
    environment: environmentSnapshot(),
    liveEnv: () => process.env,
    models: new Models(),
    plugins,
    store: providerStoreAt(marblesDir),
  });
  try {
    await configuration.read();
    if (action.kind === "enable") {
      await configuration.enable(action.id);
      return `provider ${action.id} enabled`;
    }
    await configuration.disable(action.id);
    return `provider ${action.id} disabled`;
  } finally {
    await configuration.dispose();
  }
}

export async function discoverProviderSetup(options: DiscoveryOptions) {
  const plugins = options.plugins ?? DEFAULT_PROVIDERS;
  const store = providerStoreAt(options.marblesDir);
  const discovery = configurationFor(options);
  try {
    await discovery.read();
    const { configured } = discovery;
    const workspaceConfigured =
      options.workspace !== undefined &&
      (await store.read()).workspace(options.workspace.id) !== undefined;
    const detected =
      workspaceConfigured || (configured && !options.recheck)
        ? []
        : discovery.propose().filter((entry) => entry.scope === "machine");
    const proposed = detected.filter((entry) => entry.taken === undefined);
    return {
      configured,
      offered: proposed.map(({ id, plugin }) => ({
        id,
        label: plugins.find((candidate) => candidate.id === plugin)?.label,
      })),
      reserved: detected.filter((entry) => entry.taken !== undefined),
      async save() {
        const configuration = configurationFor(options);
        try {
          await configuration.read();
          return await save(configuration, proposed, configured);
        } finally {
          await configuration.dispose();
        }
      },
    };
  } finally {
    await discovery.dispose();
  }
}

export async function setupProviders(
  options: ProviderSetupOptions
): Promise<void> {
  const setup = await discoverProviderSetup({ ...options, recheck: true });
  if (setup.configured && setup.offered.length === 0) {
    return;
  }
  for (const entry of setup.reserved) {
    options.print(
      `${entry.id} is configured for workspace ${entry.taken}, so it is not offered for the whole machine.`
    );
  }
  if (setup.offered.length === 0) {
    options.print(
      setup.reserved.length === 0
        ? "No model providers were found on this machine. Install a provider adapter alongside Marbles and its CLI, then run marbles again. See the installation guide."
        : "Nothing else to offer for the whole machine."
    );
    return;
  }
  options.print("Model providers found on this machine, in preference order:");
  for (const [index, { id, label }] of setup.offered.entries()) {
    options.print(`  ${index + 1}. ${id}${label ? ` (${label})` : ""}`);
  }
  if (await options.confirm("Use these for every workspace? [Y/n] ")) {
    options.print((await setup.save()).message);
    return;
  }
  options.print(
    "Nothing saved. Agents need providers; run marbles again to set them up."
  );
}

async function save(
  configuration: ProviderConfiguration,
  proposed: readonly Proposal[],
  configured: boolean
) {
  const added: string[] = [];
  try {
    if (configured) {
      for (const { scope: _, taken: __, ...entry } of proposed) {
        await configuration.add(entry, { scope: "machine" });
        added.push(entry.id);
      }
      return {
        configured: configuration.configured,
        conflict: false,
        message: "Saved for every workspace on this machine.",
        saved: added,
      };
    }
    const saved = await configuration.initialize(
      proposed.map(({ scope: _, taken: __, ...entry }) => entry)
    );
    return {
      configured: configuration.configured,
      conflict: false,
      message: saved
        ? "Saved for every workspace on this machine."
        : "Providers were configured meanwhile, so those were kept and nothing was saved.",
      saved: saved ? proposed.map((entry) => entry.id) : [],
    };
  } catch (error) {
    if (
      error instanceof ConfigurationError &&
      error.code === "PROVIDER_ID_TAKEN"
    ) {
      return {
        configured: configuration.configured,
        conflict: true,
        message: `${added.length > 0 ? `Saved ${added.join(", ")} for every workspace on this machine. Could not save the remaining providers` : "Nothing saved"}: ${error.message}. Run marbles again to choose from what is left.`,
        saved: added,
      };
    }
    throw error;
  }
}
