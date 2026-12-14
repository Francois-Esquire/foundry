import type {
  ModelKind,
  ProviderModelDefinition,
  TextGenerator,
} from "@foundry/models";
import type { Dialect } from "@foundry/prompts";
import {
  type Account,
  createUsage,
  meteredAccount,
  type Usage,
} from "@foundry/usage";
import {
  accountPatterns,
  ambientProblem,
  guardExecution,
  identityMaterial,
  overrideMembers,
  refusingWhenChanged,
} from "~/lib/providers/account";
import type { Drafts } from "~/lib/providers/instances";
import { ProviderInstances } from "~/lib/providers/instances";
import type {
  Execution,
  ProviderInstance,
  ProviderPlugin,
  ProviderScope,
} from "~/lib/providers/plugins";
import type {
  ProviderConfigurations,
  ProviderEntryRecord,
} from "~/lib/providers/store";
import { InvalidStoredConfiguration } from "~/lib/providers/store";
import type {
  ReadEvent,
  StoreRead,
  StoreReads,
} from "~/lib/providers/store-reads";
import {
  ALL_FINE,
  moveReads,
  RECOVERED,
  retriedOn,
} from "~/lib/providers/store-reads";
import {
  invalid,
  messageOf,
  type Proposal,
  type ProviderBudgetBinding,
  type ProviderConfigurationOptions,
  type ProviderEntry,
  ProviderStoreEditor,
  type ScopedRecord,
  undefinedProvider,
} from "./editor";
import {
  effectiveOrder,
  type OrderedProviders,
  providerAliases,
} from "./order";

// biome-ignore lint/performance/noBarrelFile: Preserve ProviderConfiguration entry point re-exports after internal editor split.
export {
  type Proposal,
  type ProviderBudgetBinding,
  type ProviderConfigurationOptions,
  type ProviderEntry,
  proposeProviders,
  type ScopedRecord,
} from "./editor";

const POLL_MS = 500;
const LIST_TIMEOUT_MS = 5000;

type Listing =
  | {
      readonly models: readonly ProviderModelDefinition[];
      readonly problem?: undefined;
    }
  | { readonly models?: undefined; readonly problem: string };

type Built =
  | { readonly entry: ProviderEntry; readonly instance?: undefined }
  | {
      readonly entry: ProviderEntry;
      readonly identity: unknown;
      readonly instance: ProviderInstance;
      readonly key: string;
    };

function budgetMatchSpecificity(
  budget: ProviderBudgetBinding,
  entryId: string,
  pluginId: string,
  billingProviderId: string | undefined
): number {
  if (budget.providers === "*") {
    return 1;
  }
  if (budget.providers.includes(entryId)) {
    return 4;
  }
  if (budget.providers.includes(pluginId)) {
    return 3;
  }
  if (
    billingProviderId !== undefined &&
    budget.providers.includes(billingProviderId)
  ) {
    return 2;
  }
  return 0;
}

function matchBudgetForProvider(
  budgets: readonly ProviderBudgetBinding[],
  entry: Pick<ProviderEntryRecord, "id" | "plugin">,
  usageAccount: Account | undefined
): ProviderBudgetBinding | undefined {
  let bestScore = 0;
  let winners: ProviderBudgetBinding[] = [];
  const billingProviderId = usageAccount?.provider?.id;
  for (const item of budgets) {
    const score = budgetMatchSpecificity(
      item,
      entry.id,
      entry.plugin,
      billingProviderId
    );
    if (score > bestScore) {
      bestScore = score;
      winners = [item];
    } else if (score > 0 && score === bestScore) {
      winners.push(item);
    }
  }
  if (winners.length > 1) {
    const names = winners
      .map((winner) => `"${winner.account.name}"`)
      .join(", ");
    throw invalid(
      `Provider "${entry.id}" matches multiple budgets (${names}); bind it to a single budget.`
    );
  }
  return winners[0];
}

function normalizeBudgetBindings(
  bindings: readonly ProviderBudgetBinding[] | undefined
): readonly ProviderBudgetBinding[] {
  if (!bindings || bindings.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  return bindings.map((binding) => {
    if (seen.has(binding.account.name)) {
      throw new Error(`Duplicate budget name "${binding.account.name}".`);
    }
    seen.add(binding.account.name);
    return binding;
  });
}

export class ProviderConfiguration {
  readonly #budgets: readonly ProviderBudgetBinding[];
  readonly #budgetNames: ReadonlySet<string>;
  readonly #editor: ProviderStoreEditor;
  readonly #owned = new ProviderInstances();
  readonly #listings = new Map<string, Listing>();
  readonly #listed = new Map<string, number>();
  readonly #lists = new AbortController();
  readonly #usage: Usage;
  readonly #owed: string[] = [];
  readonly #accounted = new WeakSet<object>();
  #reads: StoreReads = ALL_FINE;
  #heard: string[] | undefined;
  #unloaded: boolean;
  #built: readonly Built[] = [];
  #instances = new Map<string, ProviderInstance>();
  #identities = new Map<string, { digest?: string; material: unknown }>();
  #managedAccounts = new Set<string>();

  constructor(options: ProviderConfigurationOptions) {
    this.#editor = new ProviderStoreEditor(
      {
        ...options,
        plugins: new Map(options.plugins.map((plugin) => [plugin.id, plugin])),
      },
      {
        commit: (write) => this.#commit(write),
        listedModels: (plugin, settings) =>
          this.#listingOf(plugin, settings)?.models,
        reaching: (read, call, revision) =>
          this.#reaching(read, call, revision),
        ready: (entry, scope, drafts) => this.#ready(entry, scope, drafts),
        readyIds: () =>
          this.list()
            .filter((entry) => entry.position !== undefined)
            .map((entry) => entry.id),
        recordIdentityNotNeeded: () =>
          this.#move("identity key", { kind: "not needed" }),
        recordInvalidContent: (read, error, revision) =>
          this.#recordInvalidContent(read, error, revision),
      }
    );
    this.#budgets = normalizeBudgetBindings(options.budgets);
    this.#budgetNames = new Set(this.#budgets.map((item) => item.account.name));
    this.#usage = options.usage ?? createUsage();
    this.#unloaded = false;
    if (this.#budgets.length > 0) {
      this.#applyUsageAccounts(this.#planUsageAccounts([]));
    }
  }

  get configured(): boolean {
    return this.#editor.configured;
  }

  get usage(): Usage {
    return this.#usage;
  }

  require(): void {
    this.#editor.require();
  }

  propose(): readonly Proposal[] {
    return this.#editor.propose();
  }

  add(
    record: Omit<ProviderEntryRecord, "enabled"> & {
      readonly enabled?: boolean;
    },
    at: { readonly index?: number; readonly scope: ProviderScope }
  ): Promise<void> {
    return this.#editor.add(record, at);
  }

  configureMachine(
    record: ProviderEntryRecord,
    options: { readonly replaceSettings?: boolean } = {}
  ): Promise<void> {
    return this.#editor.configureMachine(record, options);
  }

  update(
    id: string,
    patch: Partial<
      Pick<ProviderEntryRecord, "default" | "defaults" | "settings">
    >
  ): Promise<void> {
    return this.#editor.edit(id, (entry) => ({ ...entry, ...patch }), true);
  }

  enable(id: string): Promise<void> {
    return this.#editor.edit(
      id,
      (entry) => ({ ...entry, enabled: true }),
      true
    );
  }

  disable(id: string): Promise<void> {
    return this.#editor.edit(
      id,
      (entry) => ({ ...entry, enabled: false }),
      false
    );
  }

  remove(id: string): Promise<void> {
    return this.#editor.remove(id);
  }

  move(id: string, index: number, scope: ProviderScope): Promise<void> {
    return this.#editor.move(id, index, scope);
  }

  setOrder(ids: readonly string[] | undefined): Promise<void> {
    return this.#editor.setOrder(ids);
  }

  replace(entries: readonly ScopedRecord[]): Promise<void> {
    return this.#editor.replace(entries);
  }

  initialize(entries: readonly ProviderEntryRecord[]): Promise<boolean> {
    return this.#editor.initialize(entries);
  }

  async read(): Promise<void> {
    if (await this.#editor.read()) {
      this.#unloaded = true;
    }
  }

  load(
    drafts: Drafts = new Map(),
    kept: ProviderConfigurations = this.#editor.view()
  ): void {
    const { fixed = [], models, plugins } = this.#editor.config;
    const machine = this.#editor.machineProviders(kept);
    const workspace = this.#editor.workspaceProviders(kept);
    const { built, cache } = this.#effective(machine, workspace, drafts);
    const used = built
      .filter(
        (each): each is Built & { instance: ProviderInstance } =>
          each.instance !== undefined && each.entry.position !== undefined
      )
      .sort((a, b) => (a.entry.position ?? 0) - (b.entry.position ?? 0));
    let nextUsageAccounts: readonly Account[];
    try {
      nextUsageAccounts = this.#planUsageAccounts(used);
      models.setProviders(
        [...fixed, ...used.map((each) => each.instance.provider)],
        providerAliases(machine, workspace, fixed, plugins.keys())
      );
    } catch (error) {
      this.#owned.discard(cache.values());
      throw error;
    }
    this.#owned.adopt(
      cache,
      used.map((each) => each.instance)
    );
    if (kept === this.#editor.kept) {
      this.#unloaded = false;
    }
    this.#built = built;
    this.#instances = new Map<string, ProviderInstance>([
      ...fixed.map((provider) => [provider.id, { provider }] as const),
      ...used.map((each) => [each.entry.id, each.instance] as const),
    ]);
    this.#identities = new Map<string, { material: unknown }>([
      ...fixed.map(
        (provider) =>
          [provider.id, { material: ["host", provider.id] }] as const
      ),
      ...used.map(
        (each) => [each.entry.id, { material: each.identity }] as const
      ),
    ]);
    this.#applyUsageAccounts(nextUsageAccounts);
  }

  async refresh(): Promise<readonly string[]> {
    await this.read();
    try {
      if (!this.#editor.configured) {
        return [];
      }
      const problems = await this.#listAll();
      if (this.#lists.signal.aborted) {
        return problems;
      }
      this.load();
      return [...problems, ...this.#undefinedProviders()];
    } catch (error) {
      throw this.#recordInvalidContent(
        "configuration",
        error,
        this.#editor.revision
      );
    }
  }

  async #commit(
    write: (drafts: Drafts) => Promise<ProviderConfigurations | false>
  ): Promise<void> {
    const drafts: Drafts = new Map();
    try {
      const landed = await write(drafts);
      if (landed !== false) {
        await this.#listAll();
        if (this.#lists.signal.aborted) {
          return;
        }
        if (landed.revision >= (this.#editor.revision ?? 0)) {
          this.load(drafts, landed);
        } else if (this.#unloaded) {
          this.load(drafts);
        }
      }
    } finally {
      this.#owned.discard(drafts.values());
    }
  }

  watch(report: (problem: string) => void): () => void {
    if (this.#editor.config.fixed !== undefined) {
      return () => undefined;
    }
    let polling = false;
    let polls = 0;
    const poll = async (number: number) => {
      const retry =
        retriedOn("configuration", this.#reads.configuration, number) ||
        retriedOn("identity key", this.#reads["identity key"], number);
      if (!retry) {
        const seen = this.#editor.revision;
        if (
          seen === undefined ||
          (await this.#editor.storeRevision()) === seen
        ) {
          return;
        }
      }
      for (const problem of await this.refresh()) {
        report(problem);
      }
    };
    const timer = setInterval(() => {
      if (polling) {
        return;
      }
      polling = true;
      polls += 1;
      const heard = this.#owed.splice(0);
      this.#heard = heard;
      poll(polls)
        .catch((error: unknown) => {
          if (!(error instanceof Object && this.#accounted.has(error))) {
            heard.push(messageOf(error));
          }
        })
        .finally(() => {
          this.#heard = undefined;
          for (const problem of heard) {
            report(problem);
          }
          polling = false;
        });
    }, POLL_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  dispose(): Promise<void> {
    this.#lists.abort();
    return this.#owned.dispose();
  }

  list(): readonly ProviderEntry[] {
    const fixed = (this.#editor.config.fixed ?? []).map(
      (provider, position): ProviderEntry => ({
        enabled: true,
        id: provider.id,
        plugin: "host",
        position,
        scope: "machine",
        state: "ready",
      })
    );
    const entries = this.#built.map((built) => ({
      ...built.entry,
      ...(built.entry.settings
        ? { settings: this.#editor.redacted(built.entry) }
        : {}),
    }));
    return [
      ...fixed,
      ...entries
        .filter((entry) => entry.position !== undefined)
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0)),
      ...entries.filter((entry) => entry.position === undefined),
    ];
  }

  instance(id: string): ProviderInstance | undefined {
    return this.#instances.get(id);
  }

  dialectOf(id: string): Dialect | undefined {
    return this.#instances.get(id)?.dialect;
  }

  dialects(): readonly Dialect[] {
    return [
      ...new Set(
        [...this.#instances.values()].flatMap((instance) =>
          instance.dialect === undefined ? [] : [instance.dialect]
        )
      ),
    ];
  }

  identityOf(id: string): string | undefined {
    const identity = this.#identities.get(id);
    if (identity) {
      identity.digest ??= this.#editor.digest(identity.material);
    }
    return identity?.digest;
  }

  executionOf(id: string): Execution | null | undefined {
    return this.#editor.config.fixed === undefined
      ? (this.#instances.get(id)?.execution ?? null)
      : undefined;
  }

  textGeneratorOf(id: string): TextGenerator | undefined {
    const instance = this.#instances.get(id);
    return instance?.textGenerator ?? instance?.provider.textGenerator;
  }

  undefinedProvider(id: string): string | undefined {
    const view = this.#editor.view();
    const { fixed = [], plugins } = this.#editor.config;
    const aliases = providerAliases(
      this.#editor.machineProviders(view),
      this.#editor.workspaceProviders(view),
      fixed,
      plugins.keys()
    );
    const target = aliases.get(id) ?? id;
    const entry = this.#built.find(
      (built) => built.entry.id === target && built.entry.enabled
    )?.entry;
    if (!entry || entry.position !== undefined) {
      return undefined;
    }
    if (!plugins.has(entry.plugin)) {
      return undefinedProvider(entry.plugin);
    }
    return entry.problem && `"${entry.id}" is unavailable: ${entry.problem}`;
  }

  async #reaching<T>(
    read: StoreRead,
    call: () => Promise<T>,
    revision?: number
  ): Promise<T> {
    try {
      const result = await call();
      this.#move(read, { kind: "succeeded" });
      return result;
    } catch (error) {
      if (error instanceof InvalidStoredConfiguration) {
        throw this.#recordInvalidContent(read, error, revision);
      }
      this.#move(read, { kind: "unreachable", message: messageOf(error) });
      if (error instanceof Object) {
        this.#accounted.add(error);
      }
      throw error;
    }
  }

  #recordInvalidContent(
    read: StoreRead,
    error: unknown,
    revision: number | undefined
  ): unknown {
    if (error instanceof InvalidStoredConfiguration) {
      this.#move(read, { kind: "invalid", message: error.message, revision });
      this.#accounted.add(error);
    }
    return error;
  }

  #ready(
    entry: ProviderEntryRecord,
    scope: ProviderScope,
    drafts: Drafts
  ): void {
    this.#editor.check(entry, scope);
    if (!entry.enabled) {
      return;
    }
    this.#editor.assertDeclaredDefaultNotShadowed(entry, scope);
    const built = this.#build(
      entry,
      scope,
      (state, problem) => ({
        entry: { ...entry, scope, state, ...(problem ? { problem } : {}) },
      }),
      drafts
    );
    if (built.entry.state === "unloadable") {
      throw invalid(built.entry.problem ?? `"${entry.id}" cannot be built`);
    }
    if (built.instance && built.instance !== this.#owned.get(built.key)) {
      drafts.set(built.key, built.instance);
    }
    this.#assertBudgetCompatible(entry, built.instance?.usage);
  }

  #move(read: StoreRead, event: ReadEvent): void {
    const { reads, reports } = moveReads(this.#reads, read, event);
    this.#reads = reads;
    for (const report of reports) {
      if (this.#heard !== undefined) {
        this.#heard.push(report);
      } else if (report === RECOVERED) {
        this.#owed.push(report);
      }
    }
  }

  #undefinedProviders(): readonly string[] {
    const view = this.#editor.view();
    const order = effectiveOrder(
      view.machine,
      this.#editor.workspaceProviders(view)
    );
    return [
      ...new Set(
        this.#built.flatMap(({ entry }) =>
          entry.enabled &&
          order.includes(entry.id) &&
          !this.#editor.config.plugins.has(entry.plugin)
            ? [entry.plugin]
            : []
        )
      ),
    ].map(undefinedProvider);
  }

  #assertBudgetCompatible(
    entry: Pick<ProviderEntryRecord, "id" | "plugin">,
    usageAccount: Account | undefined
  ): ProviderBudgetBinding | undefined {
    if (this.#budgetNames.has(entry.id)) {
      throw invalid(
        `Budget "${entry.id}" has the same name as provider "${entry.id}"; choose distinct names.`
      );
    }
    if (
      usageAccount !== undefined &&
      this.#budgetNames.has(usageAccount.name)
    ) {
      throw invalid(
        `Budget "${usageAccount.name}" has the same name as usage account "${usageAccount.name}" of provider "${entry.id}"; choose distinct names.`
      );
    }
    return matchBudgetForProvider(this.#budgets, entry, usageAccount);
  }

  #planUsageAccounts(
    used: readonly (Built & { readonly instance: ProviderInstance })[]
  ): readonly Account[] {
    const providerAccounts: Account[] = [];
    const plannedNames = new Set<string>(this.#budgetNames);
    for (const each of used) {
      const matched = this.#assertBudgetCompatible(
        each.entry,
        each.instance.usage
      );
      let planned: Account | undefined;
      if (matched !== undefined) {
        const target =
          each.instance.usage ?? meteredAccount({ name: each.entry.id });
        planned = matched.account.bind(target);
      } else if (each.instance.usage !== undefined) {
        planned = each.instance.usage;
      }
      if (planned !== undefined) {
        if (plannedNames.has(planned.name)) {
          throw invalid(
            `Duplicate usage account name "${planned.name}" for provider "${each.entry.id}".`
          );
        }
        plannedNames.add(planned.name);
        providerAccounts.push(planned);
      }
    }
    return [...providerAccounts, ...this.#budgets.map((item) => item.account)];
  }

  #applyUsageAccounts(nextAccounts: readonly Account[]): void {
    const nextNames = new Set(nextAccounts.map((account) => account.name));
    const preserved = this.#usage
      .list()
      .filter(
        (account) =>
          !(
            this.#managedAccounts.has(account.name) ||
            nextNames.has(account.name)
          )
      );
    this.#usage.setAccounts([...preserved, ...nextAccounts]);
    this.#managedAccounts = nextNames;
  }

  #effective(
    machine: OrderedProviders | undefined,
    workspace: OrderedProviders | undefined,
    drafts: Drafts
  ): {
    readonly built: readonly Built[];
    readonly cache: Map<string, ProviderInstance>;
  } {
    const fixedIds = new Set(
      (this.#editor.config.fixed ?? []).map((p) => p.id)
    );
    const scoped = [
      ...(workspace?.providers ?? []).map((entry) => ({
        entry,
        scope: "workspace" as const,
      })),
      ...(machine?.providers ?? []).map((entry) => ({
        entry,
        scope: "machine" as const,
      })),
    ];
    const count = new Map<string, number>();
    for (const { entry } of scoped) {
      if (entry.enabled) {
        count.set(entry.id, (count.get(entry.id) ?? 0) + 1);
      }
    }
    const order = effectiveOrder(machine, workspace);
    const keep = new Map<Built, Built>();
    const cache = new Map<string, ProviderInstance>();
    const results = scoped.map(({ entry, scope }): Built => {
      const report = (state: ProviderEntry["state"], why?: string): Built => ({
        entry: { ...entry, scope, state, ...(why ? { problem: why } : {}) },
      });
      if (fixedIds.has(entry.id)) {
        return report(
          "unloadable",
          `"${entry.id}" is the id of a provider the host supplied`
        );
      }
      if (entry.enabled && (count.get(entry.id) ?? 0) > 1) {
        return report(
          "unloadable",
          `"${entry.id}" is configured more than once`
        );
      }
      const problem = this.#editor.problem(
        entry,
        scope,
        (plugin, settings) => this.#listingOf(plugin, settings)?.models
      );
      if (problem) {
        return report("unloadable", problem);
      }
      if (!entry.enabled) {
        return report("excluded", "disabled");
      }
      if (!order.includes(entry.id)) {
        return report("excluded", "not in this workspace's order");
      }
      const built = this.#build(entry, scope, report, drafts);
      if (built.instance) {
        cache.set(built.key, built.instance);
      }
      return built;
    });
    let position = 0;
    for (const id of order) {
      const built = results.find(
        (result) => result.entry.id === id && result.entry.state === "ready"
      );
      if (built) {
        keep.set(built, { ...built, entry: { ...built.entry, position } });
        position += 1;
      }
    }
    return {
      built: results.map((result) => keep.get(result) ?? result),
      cache,
    };
  }

  #build(
    entry: ProviderEntryRecord,
    scope: ProviderScope,
    report: (state: ProviderEntry["state"], problem?: string) => Built,
    drafts: Drafts
  ): Built {
    const {
      environment: env,
      liveEnv,
      plugins,
      workspace,
    } = this.#editor.config;
    const plugin = plugins.get(entry.plugin) as ProviderPlugin;
    const settings = plugin.settings.parse(entry.settings ?? {});
    const patterns = accountPatterns(plugin, settings);
    const ambient = usesAmbient(plugin, settings)
      ? ambientProblem(patterns, env, liveEnv)
      : undefined;
    if (ambient) {
      return report("unavailable", ambient);
    }
    const listed = this.#listingOf(plugin, settings);
    if (plugin.list && !listed?.models) {
      return report(
        "unavailable",
        listed?.problem ?? "its models have not been listed yet"
      );
    }
    const models = listed?.models ?? plugin.catalog(settings);
    const key = JSON.stringify([scope, entry, env, listed?.models ?? null]);
    const instance =
      this.#owned.get(key) ??
      take(drafts, key) ??
      this.#instantiate(plugin, entry, {
        env,
        models,
        patterns,
        scope,
        settings,
      });
    if (typeof instance === "string") {
      return report("unloadable", instance);
    }
    return {
      entry: {
        ...entry,
        scope,
        state: instance.provider.available ? "ready" : "unavailable",
        ...(instance.provider.available
          ? {}
          : { problem: "not available on this machine" }),
      },
      identity: identityMaterial({
        entry,
        env,
        patterns,
        scope,
        settings,
        workspace: scope === "workspace" ? (workspace?.id ?? null) : null,
      }),
      instance,
      key,
    };
  }

  #instantiate(
    plugin: ProviderPlugin,
    entry: ProviderEntryRecord,
    built: {
      readonly env: Readonly<Record<string, string>>;
      readonly models: readonly ProviderModelDefinition[];
      readonly patterns: readonly string[];
      readonly scope: ProviderScope;
      readonly settings: unknown;
    }
  ): ProviderInstance | string {
    const { env, models, patterns, scope, settings } = built;
    const { liveEnv, workspace } = this.#editor.config;
    let created: ProviderInstance;
    try {
      created = plugin.create({
        ...(entry.defaults
          ? { defaults: entry.defaults as Partial<Record<ModelKind, string>> }
          : {}),
        env,
        id: entry.id,
        models,
        scope,
        settings,
        ...(scope === "workspace" && workspace ? { workspace } : {}),
      });
    } catch (error) {
      return `"${entry.plugin}" could not build it: ${messageOf(error)}`;
    }
    if (created.provider.id !== entry.id) {
      this.#owned.discard([created]);
      return `"${entry.plugin}" built an instance named "${created.provider.id}"`;
    }
    const ambient = usesAmbient(plugin, settings);
    const fallbackTextGenerator =
      created.textGenerator !== undefined &&
      created.provider.textGenerator === undefined
        ? created.textGenerator
        : undefined;
    let served = created.provider;
    if (ambient) {
      served = refusingWhenChanged(
        created.provider,
        patterns,
        env,
        liveEnv,
        fallbackTextGenerator
      );
    } else if (fallbackTextGenerator !== undefined) {
      served = overrideMembers(created.provider, {
        textGenerator: () => fallbackTextGenerator,
      });
    }
    const execution =
      ambient && created.execution !== undefined
        ? guardExecution(
            created.provider.id,
            created.execution,
            patterns,
            env,
            liveEnv
          )
        : created.execution;
    return {
      ...created,
      ...(execution === undefined ? {} : { execution }),
      provider: served,
      ...(served.textGenerator === undefined
        ? {}
        : { textGenerator: served.textGenerator }),
    };
  }

  #listingOf(plugin: ProviderPlugin, settings: unknown): Listing | undefined {
    return plugin.list
      ? this.#listings.get(
          listingKey(plugin, settings, this.#editor.config.environment)
        )
      : undefined;
  }

  async #listAll(): Promise<readonly string[]> {
    const { environment, fixed, plugins } = this.#editor.config;
    if (this.#lists.signal.aborted || fixed !== undefined) {
      return [];
    }
    let files: (OrderedProviders | undefined)[];
    try {
      files = [
        this.#editor.workspaceProviders(this.#editor.view()),
        this.#editor.machineProviders(this.#editor.view()),
      ];
    } catch {
      return [];
    }
    const [workspace, machine] = files;
    const enabled = [
      ...(workspace?.providers ?? []),
      ...(machine?.providers ?? []),
    ].filter((entry) => entry.enabled);
    const order = effectiveOrder(machine, workspace);
    const eligible = (id: string) =>
      order.includes(id) &&
      enabled.filter((entry) => entry.id === id).length === 1;
    const problems = await Promise.all(
      files.flatMap((file) =>
        (file?.providers ?? []).flatMap((entry) => {
          const plugin = plugins.get(entry.plugin);
          const parsed = plugin?.settings.safeParse(entry.settings ?? {});
          return entry.enabled &&
            plugin?.list &&
            parsed?.success &&
            eligible(entry.id) &&
            !this.#editor.isReservedId(entry)
            ? [this.#list(entry.id, plugin, parsed.data, environment)]
            : [];
        })
      )
    );
    return problems.filter((problem) => problem !== undefined);
  }

  async #list(
    id: string,
    plugin: ProviderPlugin,
    settings: unknown,
    env: Readonly<Record<string, string>>
  ): Promise<string | undefined> {
    const key = listingKey(plugin, settings, env);
    const started = (this.#listed.get(key) ?? 0) + 1;
    this.#listed.set(key, started);
    const ended = this.#lists.signal;
    const signal = AbortSignal.any([
      ended,
      AbortSignal.timeout(LIST_TIMEOUT_MS),
    ]);
    let listing: Listing;
    try {
      const models = await untilAborted(
        Promise.resolve(plugin.list?.({ env, settings, signal })),
        signal
      );
      listing = { models: models ?? [] };
    } catch (error) {
      listing = { problem: `its models could not be listed: ${reason(error)}` };
    }
    if (ended.aborted || this.#listed.get(key) !== started) {
      return undefined;
    }
    if (listing.problem === undefined) {
      this.#listings.set(key, listing);
      return undefined;
    }
    if (this.#listings.get(key)?.models) {
      return `"${id}" kept its last model list; ${listing.problem}`;
    }
    this.#listings.set(key, listing);
    return `"${id}" has no models; ${listing.problem}`;
  }
}

function reason(error: unknown): string {
  return error instanceof Error && error.name === "TimeoutError"
    ? `no answer within ${LIST_TIMEOUT_MS / 1000} s`
    : messageOf(error);
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", abort);
    });
    if (signal.aborted) {
      abort();
    } else {
      signal.addEventListener("abort", abort, { once: true });
    }
  });
}

function listingKey(
  plugin: ProviderPlugin,
  settings: unknown,
  env: Readonly<Record<string, string>>
): string {
  return JSON.stringify([plugin.id, settings, env]);
}

function take(drafts: Drafts, key: string): ProviderInstance | undefined {
  const draft = drafts.get(key);
  drafts.delete(key);
  return draft;
}

function usesAmbient(plugin: ProviderPlugin, settings: unknown) {
  return plugin.usesProcessEnvironment?.(settings) ?? plugin.ambient;
}
