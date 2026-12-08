import { Models } from "@foundry/models";
import { providerStoreForState } from "~/database/open";
import { environmentSnapshot } from "~/host/environment";
import type { Proposal } from "~/lib/providers";
import { ProviderConfiguration } from "~/lib/providers";
import type {
  ProviderPlugin,
  ProviderWorkspace,
} from "~/lib/providers/plugins";
import { ConfigurationError } from "~/lib/providers/store";
import type {
  ProviderSettingAction,
  ProviderSettingSnapshot,
} from "~/model/settings";
import { DEFAULT_PROVIDERS } from "~/providers/defaults";

interface DiscoveryOptions {
  readonly plugins?: readonly ProviderPlugin[];
  readonly recheck?: boolean;
  readonly state: string;
  readonly workspace?: ProviderWorkspace;
}

interface ProviderSetupOptions extends DiscoveryOptions {
  readonly confirm: (question: string) => Promise<boolean>;
  readonly print: (line: string) => void;
}

interface ProviderSettingsOptions {
  readonly plugins?: readonly ProviderPlugin[];
  readonly state: string;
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

export async function loadProviderSettings(
  options: ProviderSettingsOptions
): Promise<readonly ProviderSettingSnapshot[]> {
  const plugins = options.plugins ?? DEFAULT_PROVIDERS;
  const store = providerStoreForState(options.state);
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
    const configured: ProviderSettingSnapshot[] = machineProviders.map(
      (entry) => ({
        enabled: entry.enabled,
        id: entry.id,
        label: pluginLabel(plugins, entry.plugin, entry.id),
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
  const { action, state } = options;
  const plugins = options.plugins ?? DEFAULT_PROVIDERS;
  if (action.kind === "setup-detected") {
    const setup = await discoverProviderSetup({
      plugins,
      recheck: true,
      state,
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
  const configuration = new ProviderConfiguration({
    environment: environmentSnapshot(),
    liveEnv: () => process.env,
    models: new Models(),
    plugins,
    store: providerStoreForState(state),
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
  const store = providerStoreForState(options.state);
  const configure = () =>
    new ProviderConfiguration({
      environment: environmentSnapshot(),
      liveEnv: () => process.env,
      models: new Models(),
      plugins,
      store,
      ...(options.workspace ? { workspace: options.workspace } : {}),
    });
  const discovery = configure();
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
        const configuration = configure();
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
        conflict: false,
        message: "Saved for every workspace on this machine.",
      };
    }
    const saved = await configuration.initialize(
      proposed.map(({ scope: _, taken: __, ...entry }) => entry)
    );
    return {
      conflict: false,
      message: saved
        ? "Saved for every workspace on this machine."
        : "Providers were configured meanwhile, so those were kept and nothing was saved.",
    };
  } catch (error) {
    if (
      error instanceof ConfigurationError &&
      error.code === "PROVIDER_ID_TAKEN"
    ) {
      return {
        conflict: true,
        message: `${added.length > 0 ? `Saved ${added.join(", ")} for every workspace on this machine. Could not save the remaining providers` : "Nothing saved"}: ${error.message}. Run marbles again to choose from what is left.`,
      };
    }
    throw error;
  }
}
