import type {
  Models,
  Provider,
  ProviderModelDefinition,
} from "@foundry/models";
import type { BudgetAccount, Usage } from "@foundry/usage";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { LiveEnvironment } from "~/lib/providers/account";
import { BUILTIN_PROVIDER_EXPORTS } from "~/lib/providers/builtins";
import type { Drafts } from "~/lib/providers/instances";
import type {
  ProviderPlugin,
  ProviderScope,
  ProviderWorkspace,
} from "~/lib/providers/plugins";
import type {
  ProviderConfigurations,
  ProviderEntryRecord,
  ProviderStore,
  ProviderWrites,
} from "~/lib/providers/store";
import {
  ConfigurationError,
  describeIssues,
  ENV_NAME,
  empty,
  keptConfigurations,
  MemoryProviderStore,
} from "~/lib/providers/store";
import type { StoreRead } from "~/lib/providers/store-reads";
import type { OrderedProviders } from "./order";

export interface ProviderBudgetBinding {
  readonly account: BudgetAccount;
  readonly providers: readonly string[] | "*";
}

export interface ProviderConfigurationOptions {
  readonly budgets?: readonly ProviderBudgetBinding[];
  readonly declared?: readonly ProviderEntryRecord[];
  readonly environment: Readonly<Record<string, string>>;
  readonly fixed?: readonly Provider[];
  readonly liveEnv?: LiveEnvironment;
  readonly models: Models;
  readonly plugins: readonly ProviderPlugin[];
  readonly store?: ProviderStore;
  readonly usage?: Usage;
  readonly workspace?: ProviderWorkspace;
}

export interface ProviderRuntimeHooks {
  commit(
    write: (drafts: Drafts) => Promise<ProviderConfigurations | false>
  ): Promise<void>;
  listedModels(
    plugin: ProviderPlugin,
    settings: unknown
  ): readonly ProviderModelDefinition[] | undefined;
  reaching<T>(
    read: StoreRead,
    call: () => Promise<T>,
    revision?: number
  ): Promise<T>;
  ready(entry: ProviderEntryRecord, scope: ProviderScope, drafts: Drafts): void;
  readyIds(): readonly string[];
  recordIdentityNotNeeded(): void;
  recordInvalidContent(
    read: StoreRead,
    error: unknown,
    revision: number | undefined
  ): unknown;
}

export interface ProviderEntry extends ProviderEntryRecord {
  readonly position?: number;
  readonly problem?: string;
  readonly scope: ProviderScope;
  readonly state: "excluded" | "ready" | "unavailable" | "unloadable";
}

export type ScopedRecord = ProviderEntryRecord & {
  readonly scope: ProviderScope;
};

export type Proposal = ScopedRecord & { readonly taken?: string };

export type ProviderEditorConfig = Omit<
  ProviderConfigurationOptions,
  "plugins"
> & {
  readonly plugins: ReadonlyMap<string, ProviderPlugin>;
};

const ID = /^[a-z0-9][a-z0-9-]*$/;

export class ProviderStoreEditor {
  readonly config: ProviderEditorConfig;
  readonly #hooks: ProviderRuntimeHooks;
  readonly #store: ProviderStore;
  #kept: ProviderConfigurations = keptConfigurations(new Map(), 0);
  #revision: number | undefined;
  #editing: ProviderConfigurations | undefined;
  #key: Uint8Array | undefined;

  constructor(config: ProviderEditorConfig, hooks: ProviderRuntimeHooks) {
    this.config = config;
    this.#hooks = hooks;
    this.#store =
      config.fixed === undefined && config.store !== undefined
        ? config.store
        : new MemoryProviderStore();
  }

  get kept(): ProviderConfigurations {
    return this.#kept;
  }

  get revision(): number | undefined {
    return this.#revision;
  }

  get configured(): boolean {
    return this.config.fixed !== undefined || this.configuredIn(this.view());
  }

  view(): ProviderConfigurations {
    return this.#editing ?? this.#kept;
  }

  storeRevision(): Promise<number> {
    return this.#hooks.reaching("revision", () => this.#store.revision());
  }

  async read(): Promise<boolean> {
    if (this.config.fixed !== undefined) {
      return false;
    }
    const kept = await this.#hooks.reaching("configuration", () =>
      this.#store.read()
    );
    const adopted = this.#adopt(kept);
    await this.#keyed(kept);
    return adopted;
  }

  machineProviders(kept: ProviderConfigurations): OrderedProviders | undefined {
    const { machine } = kept;
    const { declared } = this.config;
    if (!(machine && declared?.length) || this.config.fixed !== undefined) {
      return machine;
    }
    const reserved = new Set(declared.map((entry) => entry.id));
    return {
      ...machine,
      providers: machine.providers.filter((entry) => !reserved.has(entry.id)),
    };
  }

  workspaceProviders(
    kept: ProviderConfigurations
  ): OrderedProviders | undefined {
    const id = this.config.workspace?.id;
    const stored = id === undefined ? undefined : kept.workspace(id);
    const { declared } = this.config;
    if (!declared?.length || this.config.fixed !== undefined) {
      return stored;
    }
    const reserved = new Set(declared.map((entry) => entry.id));
    return {
      ...stored,
      providers: [
        ...declared,
        ...(stored?.providers ?? []).filter((entry) => !reserved.has(entry.id)),
      ],
    };
  }

  configuredIn(kept: ProviderConfigurations): boolean {
    return (
      kept.machine !== undefined || this.workspaceProviders(kept) !== undefined
    );
  }

  require(): void {
    if (!this.configured) {
      throw new ConfigurationError(
        "PROVIDERS_NOT_CONFIGURED",
        "No model providers are configured. Run marbles providers setup --yes (or marbles providers to inspect detected providers)."
      );
    }
  }

  propose(): readonly Proposal[] {
    return proposeProviders(
      this.view(),
      this.config.plugins.values(),
      this.config.environment,
      { checkTaken: this.config.fixed === undefined }
    );
  }

  isReservedId(entry: ProviderEntryRecord): boolean {
    return entry.id !== entry.plugin && this.config.plugins.has(entry.id);
  }

  problem(
    entry: ProviderEntryRecord,
    scope: ProviderScope,
    listedModels?: (
      plugin: ProviderPlugin,
      settings: unknown
    ) => readonly ProviderModelDefinition[] | undefined
  ): string | undefined {
    if (!ID.test(entry.id)) {
      return `"${entry.id}" is not a valid provider id`;
    }
    const plugin = this.config.plugins.get(entry.plugin);
    if (!plugin) {
      return undefinedProvider(entry.plugin);
    }
    if (this.isReservedId(entry)) {
      return `"${entry.id}" is reserved for the "${entry.id}" provider plugin`;
    }
    if (plugin.binding === "workspace" && scope === "machine") {
      return `"${entry.plugin}" must be configured for a workspace`;
    }
    const parsed = plugin.settings.safeParse(entry.settings ?? {});
    if (!parsed.success) {
      return `settings do not fit "${entry.plugin}": ${describeIssues(parsed.error)}`;
    }
    const secretProblem = invalidSecretReference(plugin, entry.settings);
    if (secretProblem) {
      return secretProblem;
    }
    let catalog: ReturnType<ProviderPlugin["catalog"]>;
    try {
      const listed = listedModels?.(plugin, parsed.data);
      if (plugin.list && !listed) {
        return undefined;
      }
      catalog = listed ?? plugin.catalog(parsed.data);
    } catch (error) {
      return `"${entry.plugin}" could not list its catalog: ${messageOf(error)}`;
    }
    for (const [kind, model] of Object.entries(entry.defaults ?? {})) {
      if (!catalog.some((row) => row.id === model && row.kind === kind)) {
        return `the default ${kind} model "${model}" is not in the catalog`;
      }
    }
    return undefined;
  }

  check(entry: ProviderEntryRecord, scope: ProviderScope): void {
    const issue = this.problem(entry, scope, (plugin, settings) =>
      this.#hooks.listedModels(plugin, settings)
    );
    if (issue) {
      throw invalid(issue);
    }
  }

  assertDeclaredDefaultNotShadowed(
    entry: ProviderEntryRecord,
    scope: ProviderScope
  ): void {
    if (
      scope === "workspace" &&
      entry.default &&
      this.config.declared?.some(
        (other) =>
          other.enabled &&
          other.default &&
          other.plugin === entry.plugin &&
          other.id !== entry.id
      )
    ) {
      throw invalid(
        `The default for "${entry.plugin}" is declared in workspace source; edit its declaration.`
      );
    }
  }

  redacted(entry: ProviderEntryRecord): Record<string, unknown> {
    const plugin = this.config.plugins.get(entry.plugin);
    return Object.fromEntries(
      Object.entries(entry.settings ?? {}).map(([key, value]) =>
        plugin?.secrets?.includes(key)
          ? [
              key,
              typeof value === "string" && ENV_NAME.test(value)
                ? `$${value}`
                : "<redacted>",
            ]
          : [key, value]
      )
    );
  }

  digest(material: unknown): string {
    if (this.#key === undefined) {
      if (this.config.fixed === undefined) {
        throw new ConfigurationError(
          "CONFIGURATION_UNREADABLE",
          "an instance identity was asked for before the stored identity key was read"
        );
      }
      this.#key = crypto.getRandomValues(new Uint8Array(32));
    }
    return bytesToHex(
      hmac(
        sha256,
        this.#key,
        new TextEncoder().encode(JSON.stringify(material))
      )
    ).slice(0, 32);
  }

  async add(
    record: Omit<ProviderEntryRecord, "enabled"> & {
      readonly enabled?: boolean;
    },
    at: { readonly index?: number; readonly scope: ProviderScope }
  ): Promise<void> {
    const entry: ProviderEntryRecord = { enabled: true, ...record };
    this.check(entry, at.scope);
    await this.#hooks.commit((drafts) =>
      this.#write((current) => {
        const file = this.#readFile(current, at.scope) ?? empty();
        if (file.providers.some((existing) => existing.id === entry.id)) {
          throw taken(
            `"${entry.id}" is already configured at ${at.scope} scope`
          );
        }
        if (entry.enabled) {
          this.#refuseTaken(entry.id, at.scope);
        }
        this.#hooks.ready(entry, at.scope, drafts);
        const providers = preferInstance(
          insert(file.providers, entry, at.index),
          entry
        );
        const order =
          at.scope === "workspace" && file.order
            ? insert(file.order, entry.id, at.index)
            : file.order;
        return {
          [at.scope]: { ...file, providers, ...(order ? { order } : {}) },
        };
      })
    );
  }

  configureMachine(
    record: ProviderEntryRecord,
    options: { readonly replaceSettings?: boolean } = {}
  ): Promise<void> {
    return this.#hooks.commit((drafts) =>
      this.#write((current) => {
        const file = current.machine ?? empty();
        const previous = file.providers.find((entry) => entry.id === record.id);
        if (previous && previous.plugin !== record.plugin) {
          throw taken(
            `"${record.id}" is already configured for ${previous.plugin}`
          );
        }
        this.#refuseTaken(record.id, "machine");
        const configured = {
          ...previous,
          ...record,
          settings: {
            ...(options.replaceSettings ? {} : previous?.settings),
            ...record.settings,
          },
        };
        this.#hooks.ready(configured, "machine", drafts);
        const providers = previous
          ? file.providers.map((entry) =>
              entry.id === configured.id ? configured : entry
            )
          : [...file.providers, configured];
        return {
          machine: {
            ...file,
            providers: preferInstance(providers, configured),
          },
        };
      })
    );
  }

  edit(
    id: string,
    change: (
      entry: ProviderEntryRecord,
      scope: ProviderScope
    ) => ProviderEntryRecord,
    validate: boolean
  ): Promise<void> {
    return this.#hooks.commit((drafts) =>
      this.#write((current) => {
        const scope = this.#scopeOf(id);
        const file = this.#readFile(current, scope) ?? empty();
        const previous = file.providers.find((entry) => entry.id === id);
        if (!previous) {
          throw invalid(`"${id}" is not configured`);
        }
        const next = change(previous, scope);
        if (validate) {
          this.#hooks.ready(next, scope, drafts);
          if (next.enabled) {
            this.#refuseTaken(next.id, scope);
          }
        }
        const providers = file.providers.map((entry) =>
          entry.id === id ? next : entry
        );
        return {
          [scope]: { ...file, providers: preferInstance(providers, next) },
        };
      })
    );
  }

  remove(id: string): Promise<void> {
    return this.#hooks.commit(() =>
      this.#write((current) => {
        const scope = this.#scopeOf(id);
        const file = this.#readFile(current, scope) ?? empty();
        const order = file.order?.filter((each) => each !== id);
        return {
          [scope]: {
            ...file,
            providers: file.providers.filter((entry) => entry.id !== id),
            ...(order ? { order } : {}),
          },
        };
      })
    );
  }

  move(id: string, index: number, scope: ProviderScope): Promise<void> {
    if (scope === "machine") {
      return this.#hooks.commit(() =>
        this.#write((current) => {
          const file = current.machine ?? empty();
          const entry = file.providers.find((each) => each.id === id);
          if (!entry) {
            throw invalid(`"${id}" is not configured at machine scope`);
          }
          return {
            machine: {
              ...file,
              providers: insert(
                file.providers.filter((each) => each.id !== id),
                entry,
                index
              ),
            },
          };
        })
      );
    }
    const currentReady = this.#hooks.readyIds();
    return this.#hooks.commit(() =>
      this.#write((current) => {
        const file = current.workspace(this.#workspaceId());
        const base = file?.order ?? currentReady;
        return {
          workspace: {
            ...(file ?? empty()),
            order: insert(
              base.filter((each) => each !== id),
              id,
              index
            ),
          },
        };
      })
    );
  }

  setOrder(ids: readonly string[] | undefined): Promise<void> {
    return this.#hooks.commit(() =>
      this.#write((current) => {
        const { order: _, ...rest } =
          current.workspace(this.#workspaceId()) ?? empty();
        return {
          workspace: ids === undefined ? rest : { ...rest, order: [...ids] },
        };
      })
    );
  }

  async replace(entries: readonly ScopedRecord[]): Promise<void> {
    uniqueDefaults(entries.filter((entry) => entry.scope === "workspace"));
    uniqueDefaults(entries.filter((entry) => entry.scope === "machine"));
    const ids = entries.map((entry) => entry.id);
    const repeated = ids.find((id, index) => ids.indexOf(id) !== index);
    if (repeated !== undefined) {
      throw taken(`"${repeated}" is listed more than once`);
    }
    if (entries.some((entry) => entry.scope === "workspace")) {
      this.#workspaceId();
    }
    await this.#hooks.commit((drafts) => {
      for (const { scope, ...entry } of entries) {
        this.#hooks.ready(entry, scope, drafts);
      }
      const of = (scope: ProviderScope) =>
        entries
          .filter((entry) => entry.scope === scope)
          .map(({ scope: _, ...entry }) => entry);
      return this.#write(() => {
        const machineEntries = of("machine");
        for (const entry of machineEntries) {
          if (entry.enabled) {
            this.#refuseTaken(entry.id, "machine", { replacing: true });
          }
        }
        return {
          machine: { providers: machineEntries, version: 1 },
          ...(this.config.workspace
            ? { workspace: { providers: of("workspace"), version: 1 } }
            : {}),
        };
      });
    });
  }

  async initialize(entries: readonly ProviderEntryRecord[]): Promise<boolean> {
    uniqueDefaults(entries);
    let written = false;
    await this.#hooks.commit(async (drafts) => {
      for (const entry of entries) {
        this.#hooks.ready(entry, "machine", drafts);
      }
      const landed = await this.#write((current) => {
        if (current.machine !== undefined) {
          return {};
        }
        for (const entry of entries) {
          this.#refuseTaken(entry.id, "machine");
        }
        written = true;
        return { machine: { providers: [...entries], version: 1 } };
      });
      return written ? landed : false;
    });
    return written;
  }

  #readFile(current: ProviderConfigurations, scope: ProviderScope) {
    return scope === "machine"
      ? current.machine
      : current.workspace(this.#workspaceId());
  }

  #workspaceId(): string {
    const id = this.config.workspace?.id;
    if (id === undefined) {
      throw invalid(
        "this engine hosts no workspace, so it has no workspace scope"
      );
    }
    return id;
  }

  #scopeOf(id: string): ProviderScope {
    if (this.config.declared?.some((entry) => entry.id === id)) {
      throw invalid(
        `"${id}" is declared in workspace source; edit its declaration`
      );
    }
    const workspaceId = this.config.workspace?.id;
    if (
      workspaceId !== undefined &&
      this.view()
        .workspace(workspaceId)
        ?.providers.some((entry) => entry.id === id)
    ) {
      return "workspace";
    }
    if (this.view().machine?.providers.some((entry) => entry.id === id)) {
      return "machine";
    }
    throw invalid(`"${id}" is not configured`);
  }

  #refuseTaken(
    id: string,
    scope: ProviderScope,
    options: { readonly replacing?: boolean } = {}
  ): void {
    if (this.config.declared?.some((entry) => entry.id === id)) {
      throw taken(`"${id}" is declared in workspace source`);
    }
    if (this.config.fixed?.some((provider) => provider.id === id)) {
      throw taken(`"${id}" is the id of a provider the host supplied`);
    }
    if (scope === "workspace") {
      if (
        this.view().machine?.providers.some(
          (entry) => entry.id === id && entry.enabled
        )
      ) {
        throw taken(`"${id}" is already configured for the whole machine`);
      }
      return;
    }
    if (this.config.fixed === undefined) {
      const own = options.replacing ? this.config.workspace?.id : undefined;
      const workspace = takenInWorkspaces(this.view(), id, own);
      if (workspace !== undefined) {
        throw taken(`"${id}" is already configured for workspace ${workspace}`);
      }
    }
  }

  async #write(
    edit: (current: ProviderConfigurations) => ProviderWrites
  ): Promise<ProviderConfigurations> {
    const landed = await this.#store.update(
      this.config.workspace?.id,
      (current) => {
        this.#editing = current;
        try {
          return edit(current);
        } finally {
          this.#editing = undefined;
        }
      }
    );
    this.#adopt(landed);
    await this.#keyed(landed);
    return landed;
  }

  #adopt(kept: ProviderConfigurations): boolean {
    if (this.#revision !== undefined && kept.revision < this.#revision) {
      return false;
    }
    this.#kept = kept;
    this.#revision = kept.revision;
    return true;
  }

  async #keyed(kept: ProviderConfigurations): Promise<void> {
    if (this.#key !== undefined) {
      return;
    }
    let configured: boolean;
    try {
      configured = this.configuredIn(kept);
    } catch (error) {
      this.#hooks.recordIdentityNotNeeded();
      throw this.#hooks.recordInvalidContent(
        "configuration",
        error,
        kept.revision
      );
    }
    if (!configured) {
      this.#hooks.recordIdentityNotNeeded();
      return;
    }
    const key = await this.#hooks.reaching(
      "identity key",
      () => this.#store.identityKey(true),
      kept.revision
    );
    this.#key ??= key;
  }
}

export function invalid(message: string): ConfigurationError {
  return new ConfigurationError("PROVIDER_ENTRY_INVALID", message);
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function undefinedProvider(plugin: string): string {
  const name = Object.hasOwn(BUILTIN_PROVIDER_EXPORTS, plugin)
    ? BUILTIN_PROVIDER_EXPORTS[plugin]
    : undefined;
  const fix =
    name === undefined
      ? 'pass its provider object to defineProvider, imported from "@foundry.sh/marbles/providers", and export it from the workspace\'s source'
      : `add to the workspace's source: import { defineProvider } from "@foundry.sh/marbles/providers"; import { ${name} } from "@foundry.sh/marbles/providers/${plugin}"; export const ${name}Provider = defineProvider(${name});`;
  return `provider "${plugin}" is unavailable: this workspace does not define it; to use it, ${fix}`;
}

function insert<T>(items: readonly T[], item: T, index?: number): T[] {
  const at =
    index === undefined
      ? items.length
      : Math.max(0, Math.min(index, items.length));
  return [...items.slice(0, at), item, ...items.slice(at)];
}

function taken(message: string): ConfigurationError {
  return new ConfigurationError("PROVIDER_ID_TAKEN", message);
}

function uniqueDefaults(entries: readonly ProviderEntryRecord[]) {
  const seen = new Set<string>();
  for (const entry of entries.filter((item) => item.default)) {
    if (seen.has(entry.plugin)) {
      throw invalid(`Choose one default for "${entry.plugin}" in each scope.`);
    }
    seen.add(entry.plugin);
  }
}

function preferInstance(
  entries: ProviderEntryRecord[],
  preferred: ProviderEntryRecord
) {
  if (!preferred.default) {
    return entries;
  }
  return entries.map((entry) => {
    if (
      entry.plugin === preferred.plugin &&
      entry.id !== preferred.id &&
      entry.default
    ) {
      const { default: _, ...rest } = entry;
      return rest;
    }
    return entry;
  });
}

function invalidSecretReference(
  plugin: ProviderPlugin,
  settings: Readonly<Record<string, unknown>> | undefined
): string | undefined {
  for (const key of plugin.secrets ?? []) {
    const value = settings?.[key];
    if (
      value !== undefined &&
      !(typeof value === "string" && ENV_NAME.test(value))
    ) {
      return `"${key}" must name an environment variable, not hold a value`;
    }
  }
  return undefined;
}

function takenInWorkspaces(
  view: ProviderConfigurations,
  id: string,
  excludeWorkspace?: string
): string | undefined {
  return view.workspaces.find(
    (workspace) =>
      workspace !== excludeWorkspace &&
      (view
        .workspace(workspace)
        ?.providers.some((entry) => entry.id === id && entry.enabled) ??
        false)
  );
}

export function proposeProviders(
  kept: ProviderConfigurations,
  plugins: Iterable<ProviderPlugin>,
  env: Readonly<Record<string, string>>,
  options: { readonly checkTaken?: boolean } = {}
): readonly Proposal[] {
  const checkTaken = options.checkTaken ?? true;
  return [...plugins].flatMap((plugin) => {
    if (kept.machine?.providers.some((entry) => entry.id === plugin.id)) {
      return [];
    }
    const settings = plugin.detect?.({ env });
    if (settings === undefined || settings === null) {
      return [];
    }
    const scope: ProviderScope =
      plugin.binding === "workspace" ? "workspace" : "machine";
    const usedBy =
      scope === "machine" && checkTaken
        ? takenInWorkspaces(kept, plugin.id)
        : undefined;
    return [
      {
        enabled: true,
        id: plugin.id,
        plugin: plugin.id,
        scope,
        ...(usedBy === undefined ? {} : { taken: usedBy }),
        ...(Object.keys(settings as object).length > 0
          ? { settings: settings as Record<string, unknown> }
          : {}),
      },
    ];
  });
}
