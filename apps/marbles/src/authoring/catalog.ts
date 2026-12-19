import { canonicalizeJson } from "@foundry/lib/json";
import type { Output } from "ai";
import type { AnyDefinition, LockedNode } from "~/lib/definitions";
import { quoteOrigin } from "~/lib/definitions";
import {
  AGENT_META,
  DEFAULT_PROVIDER,
  EXPLICIT_NAME,
  MONITOR_META,
  OBSERVER_META,
  SCHEDULE_META,
  STATIC_TREE,
} from "~/lib/definitions/handles";
import type { MonitorRecord } from "~/lib/definitions/registry";
import type {
  AgentLike,
  ArtifactDefinition,
  ExecutionConfig,
  SandboxDefinition,
} from "~/lib/definitions/types";
import { sourceKey } from "~/lib/events/source";
import { CLI_HARNESS_IDS } from "~/lib/managers/cli-harnesses";
import type { ProviderPlugin } from "~/lib/providers/plugins";
import type { ProviderEntryRecord } from "~/lib/providers/store";
import type { Launch } from "~/lib/runs/launch";
import { isLaunch, launchValues } from "~/lib/runs/launch";
import type { Schedule } from "~/lib/schedule/triggers";
import { sha256HexSync } from "~/lib/shared/hash";
import type { BudgetDeclaration } from "./budget";
import type { PendingBatch } from "./collect";
import { collectBatch, normalizedPath, walkStaticTree } from "./collect";
import type { PoolConfig } from "./config";
import { configOf } from "./config";
import type { CollectInput, DeclaredObserver } from "./declarations";
import { isWorkspaceDefinition, taggedProvider } from "./declarations";
import type { AgentMeta } from "./instances";
import type { ObserverMeta } from "./observe";
import type { MonitorMeta, ScheduleMeta } from "./triggers";
import { scheduleKeyBase } from "./triggers";

export type {
  CollectInput,
  DeclaredObserver,
  ModuleSource,
  WorkspaceDeclaration,
  WorkspaceDeclarationItem,
  WorkspaceInput,
  WorkspaceModule,
} from "./declarations";

const DEFAULT_POOL = "default";
const ORIGIN_LINE = /:\d+$/;
const DEFAULT_PROVIDER_IDS: ReadonlySet<string> = new Set([
  ...CLI_HARNESS_IDS,
  "antigravity",
  "hermes",
  "cursor",
  "opencode",
]);

export class Catalog {
  readonly pools = new Map<
    string,
    {
      readonly config: PoolConfig;
      readonly file: string;
      readonly source: object;
    }
  >();
  readonly filePools = new Map<string, string>();
  readonly agents = new Map<string, AgentLike<Output.Output>>();
  readonly artifacts = new Map<string, ArtifactDefinition>();
  readonly budgets = new Map<string, BudgetDeclaration>();
  readonly definitions = new Map<string, AnyDefinition>();
  readonly monitors = new Map<string, MonitorRecord>();
  readonly observers: DeclaredObserver[] = [];
  readonly providerEntries: ProviderEntryRecord[] = [];
  readonly providers = new Map<string, ProviderPlugin>();
  readonly sandboxes = new Map<string, SandboxDefinition>();
  readonly schedules = new Map<string, Schedule>();
  readonly warnings: string[] = [];
  readonly workspaces = new Set<string>();
  #defaults: Omit<ExecutionConfig, "workspace"> = {};
  #defaultsFile: string | undefined;
  #defaultsSource: object | undefined;

  readonly #counters = new Map<string, number>();
  #syntheticScope = 0;
  readonly #inferred = new Set<string>();
  readonly #providerOrigins = new Map<string, string | undefined>();
  readonly #budgetOrigins = new Map<string, string | undefined>();
  readonly #definitionNames = new Map<AnyDefinition, string>();
  readonly #definitionOrigins = new Map<string, string | undefined>();
  readonly #nestedDefinitions = new Set<AnyDefinition>();
  readonly #structuralIdentities = new Map<AnyDefinition, string>();
  readonly #agentIds = new Map<object, string>();
  readonly #seenBudgets = new Set<object>();
  readonly #seenConfigs = new Set<object>();
  readonly #seenMonitors = new Set<object>();
  readonly #seenObservers = new Set<object>();
  readonly #implicitProviders = new Set<ProviderPlugin>();
  readonly #seenProviders = new Set<object>();
  readonly #seenSchedules = new Set<object>();
  readonly #scheduleTargets = new Set<AnyDefinition>();
  readonly #agents = new Map<
    string,
    {
      readonly define?: object;
      readonly digest: string;
      readonly origin: string | undefined;
    }
  >();

  static collect(input: CollectInput): Catalog {
    const into = new Catalog();
    into.collect(input);
    into.validate();
    return into;
  }

  configure(file: string, value: unknown): void {
    const config = configOf(file, value);
    if (config === undefined) {
      return;
    }
    const source = value as object;
    for (const [name, pool] of Object.entries(config.pools ?? {})) {
      const previous = this.pools.get(name);
      if (
        previous !== undefined &&
        previous.source !== source &&
        normalizedPath(previous.file) !== normalizedPath(file)
      ) {
        throw new Error(
          `pool "${name}" declared in both ${previous.file} and ${file}`
        );
      }
      this.pools.set(name, { config: pool, file, source });
    }
    if (config.pool !== undefined) {
      this.filePools.set(normalizedPath(file), config.pool);
    }
    this.#applyExecutionDefaults(file, source, config);
    if (!this.#seenConfigs.has(source)) {
      this.#seenConfigs.add(source);
      for (const item of config.providers ?? []) {
        if ("implementation" in item) {
          const plugin =
            taggedProvider(item.implementation) ?? item.implementation;
          this.#seenProviders.add(item.implementation);
          this.provide(plugin, file, true);
          this.#declareProvider(item.entry);
          continue;
        }
        const plugin = taggedProvider(item) ?? item;
        this.#seenProviders.add(item);
        this.provide(plugin, file);
      }
      for (const item of config.budgets ?? []) {
        this.#registerBudget(item, file);
      }
    }
  }

  #registerBudget(item: BudgetDeclaration, origin: string | undefined): void {
    this.#seenBudgets.add(item);
    const existing = this.budgets.get(item.name);
    if (existing !== undefined) {
      if (existing === item) {
        return;
      }
      const priorOrigin = this.#budgetOrigins.get(item.name);
      throw new Error(
        `budget "${item.name}" already declared${quoteOrigin(priorOrigin)}; cannot declare another budget with the same name${quoteOrigin(origin)}`
      );
    }
    this.budgets.set(item.name, item);
    this.#budgetOrigins.set(item.name, origin);
  }

  #declareProvider(item: ProviderEntryRecord): void {
    if (this.providerEntries.some((entry) => entry.id === item.id)) {
      throw new Error(
        `provider instance "${item.id}" declared more than once in workspace source`
      );
    }
    if (
      item.enabled &&
      item.default &&
      this.providerEntries.some(
        (entry) =>
          entry.enabled && entry.default && entry.plugin === item.plugin
      )
    ) {
      throw new Error(
        `multiple default instances of "${item.plugin}" in workspace source`
      );
    }
    this.providerEntries.push(item);
  }

  #applyExecutionDefaults(
    file: string,
    source: object,
    config: Pick<ExecutionConfig, "profile" | "sandbox" | "worktree">
  ): void {
    if (
      config.sandbox === undefined &&
      config.worktree === undefined &&
      config.profile === undefined
    ) {
      return;
    }
    if (
      this.#defaultsSource !== undefined &&
      this.#defaultsSource !== source &&
      this.#defaultsFile !== undefined &&
      normalizedPath(this.#defaultsFile) !== normalizedPath(file)
    ) {
      throw new Error(
        `execution defaults (sandbox/worktree/profile) declared in both ${this.#defaultsFile} and ${file}`
      );
    }
    this.#defaults = {
      ...(config.profile === undefined ? {} : { profile: config.profile }),
      ...(config.sandbox === undefined ? {} : { sandbox: config.sandbox }),
      ...(config.worktree === undefined ? {} : { worktree: config.worktree }),
    };
    this.#defaultsFile = file;
    this.#defaultsSource = source;
    this.#collectConfigWorkspaces(config);
  }

  validateConfig(warn?: (message: string) => void): void {
    for (const [file, pool] of this.filePools) {
      if (pool !== DEFAULT_POOL && !this.pools.has(pool)) {
        throw new Error(`${file}: unknown pool "${pool}"`);
      }
    }
    for (const [name, definition] of this.definitions) {
      const configPool = definition.config?.pool;
      if (
        configPool !== undefined &&
        configPool !== DEFAULT_POOL &&
        !this.pools.has(configPool)
      ) {
        throw new Error(
          `${definition.kind} "${name}"${quoteOrigin(this.originOf(name))}: unknown pool "${configPool}"`
        );
      }
    }
    const filesWithDefinitions = new Set<string>();
    for (const name of this.definitions.keys()) {
      const origin = this.originOf(name);
      if (origin !== undefined) {
        filesWithDefinitions.add(
          normalizedPath(origin.replace(ORIGIN_LINE, ""))
        );
      }
    }
    for (const [file, pool] of this.filePools) {
      if (!filesWithDefinitions.has(file)) {
        warn?.(
          `${file}: defineConfig({ pool: "${pool}" }) has no effect because this file exports no steps or workflows; set pool on individual steps or workflows via .config({ pool: "${pool}" }) or move defineConfig({ pool }) into the file that exports them`
        );
      }
    }
    if (this.#defaultsFile !== undefined && this.definitions.size === 0) {
      warn?.(
        `${this.#defaultsFile}: defineConfig() execution defaults have no effect because no steps or workflows are registered`
      );
    }
  }

  validateSchedules(): void {
    for (const record of this.schedules.values()) {
      this.#requireTarget("schedule", record.key, record.workflow);
    }
    for (const record of this.monitors.values()) {
      if (isLaunch(record.handler)) {
        this.#requireTarget("monitor", record.key, record.handler.workflow);
      }
    }
  }

  #requireTarget(word: string, key: string, workflow: string): void {
    if (!this.definitions.has(workflow)) {
      throw new Error(
        `${word} "${key}": target "${workflow}" is not registered in this workspace; export it or include it in the workspace declarations`
      );
    }
  }

  validate(options?: {
    readonly warn?: (message: string) => void;
  }): readonly string[] {
    this.warnings.length = 0;
    const emit = (message: string): void => {
      this.warnings.push(message);
      options?.warn?.(message);
    };
    this.validateConfig(emit);
    this.validateSchedules();
    return [...this.warnings];
  }

  poolRecords(): Readonly<Record<string, PoolConfig>> {
    return Object.fromEntries(
      [...this.pools].map(([name, entry]) => [name, entry.config])
    );
  }

  executionDefaults(): Omit<ExecutionConfig, "workspace"> {
    return { ...this.#defaults };
  }

  defaultsFile(): string | undefined {
    return this.#defaultsFile;
  }

  poolFor(origin: string | undefined): string | undefined {
    return origin === undefined
      ? undefined
      : this.filePools.get(normalizedPath(origin.replace(ORIGIN_LINE, "")));
  }

  definitionNameOf(definition: AnyDefinition): string | undefined {
    return this.#definitionNames.get(definition) ?? definition.name;
  }

  originOf(target: string | AnyDefinition): string | undefined {
    if (typeof target === "string") {
      return (
        this.#definitionOrigins.get(target) ??
        this.definitions.get(target)?.origin
      );
    }
    const name = this.#definitionNames.get(target);
    if (name !== undefined) {
      return this.#definitionOrigins.get(name) ?? target.origin;
    }
    return target.origin;
  }

  poolForDefinition(target: string | AnyDefinition): string | undefined {
    const definition =
      typeof target === "string" ? this.definitions.get(target) : target;
    if (definition?.config?.pool !== undefined) {
      return definition.config.pool;
    }
    return this.poolFor(this.originOf(target));
  }

  structuralIdentityOf(definition: AnyDefinition): string | undefined {
    return this.#structuralIdentities.get(definition);
  }

  agentIdOf(agent: AgentLike<Output.Output>): string | undefined {
    const direct = this.#agentIds.get(agent);
    if (direct !== undefined) {
      return direct;
    }
    const meta = (agent as { [AGENT_META]?: AgentMeta })[AGENT_META];
    return meta?.root === undefined ? undefined : this.#agentIds.get(meta.root);
  }

  agentNames(): ReadonlySet<string> {
    return new Set(this.agents.keys());
  }

  hasCollected(declaration: object): boolean {
    if (
      this.#definitionNames.has(declaration as AnyDefinition) ||
      this.#nestedDefinitions.has(declaration as AnyDefinition) ||
      this.#scheduleTargets.has(declaration as AnyDefinition) ||
      this.#agentIds.has(declaration) ||
      this.#seenSchedules.has(declaration) ||
      this.#seenMonitors.has(declaration) ||
      this.#seenObservers.has(declaration) ||
      this.#seenProviders.has(declaration) ||
      this.#seenBudgets.has(declaration)
    ) {
      return true;
    }
    const meta = (declaration as { [AGENT_META]?: AgentMeta })[AGENT_META];
    return meta?.root !== undefined && this.#agentIds.has(meta.root);
  }

  collect(input: CollectInput): this {
    const batch = collectBatch(input, (prefix) => {
      this.#syntheticScope += 1;
      return `\0synthetic:${prefix}#${String(this.#syntheticScope)}`;
    });

    for (const entry of batch.configs) {
      this.configure(entry.file, entry.value);
    }

    this.#registerDefinitions(batch.definitions);
    this.#registerAgents(batch.agents);
    for (const entry of batch.budgets) {
      this.#registerBudget(entry.value, entry.file);
    }
    this.#registerResources(batch);
    this.#registerObservers(batch.observers);
    this.#registerSchedules(batch.schedules);
    this.#registerMonitors(batch.monitors);

    return this;
  }

  #registerDefinitions(entries: PendingBatch["definitions"]): void {
    for (const entry of entries) {
      this.#registerDefinitionEntry(entry);
    }
  }

  #registerDefinitionEntry(entry: PendingBatch["definitions"][number]): void {
    const { exportKey, file, value } = entry;
    const explicit = EXPLICIT_NAME in value || value.name !== undefined;
    const inferredKey =
      exportKey !== undefined && exportKey !== "default"
        ? exportKey
        : undefined;
    const resolvedName = explicit ? value.name : inferredKey;
    if (resolvedName === undefined) {
      return;
    }
    const origin = value.origin ?? file;
    const priorName = this.#definitionNames.get(value);
    if (priorName !== undefined) {
      if (priorName !== resolvedName) {
        const priorOrigin = this.#definitionOrigins.get(priorName);
        throw new Error(
          `definition already registered as "${priorName}"${quoteOrigin(priorOrigin)}; cannot also register it as "${resolvedName}"${quoteOrigin(origin)}; name it explicitly or export it under one name`
        );
      }
      this.#preservePoolOrigin(resolvedName, origin);
      return;
    }
    const staticTree = (value as { [STATIC_TREE]?: LockedNode })[STATIC_TREE];
    if (value.kind === "workflow" && staticTree !== undefined) {
      walkStaticTree(
        staticTree,
        resolvedName,
        [],
        this.workspaces,
        this.#structuralIdentities,
        this.#nestedDefinitions
      );
    }
    this.define(value, !explicit, { name: resolvedName, origin });
    this.#definitionNames.set(value, resolvedName);
    this.#collectConfigWorkspaces(value.config);
  }

  #collectConfigWorkspaces(config: ExecutionConfig | undefined): void {
    if (config === undefined) {
      return;
    }
    if (config.workspace !== undefined) {
      this.workspaces.add(config.workspace.path);
    }
    if (
      typeof config.sandbox === "object" &&
      config.sandbox !== null &&
      "mount" in config.sandbox &&
      isWorkspaceDefinition(config.sandbox.mount)
    ) {
      this.workspaces.add(config.sandbox.mount.path);
    }
  }

  #preservePoolOrigin(name: string, candidateOrigin: string | undefined): void {
    if (candidateOrigin === undefined) {
      return;
    }
    const existingOrigin = this.#definitionOrigins.get(name);
    if (
      this.poolFor(existingOrigin) === undefined &&
      this.poolFor(candidateOrigin) !== undefined
    ) {
      this.#definitionOrigins.set(name, candidateOrigin);
    } else if (existingOrigin === undefined) {
      this.#definitionOrigins.set(name, candidateOrigin);
    }
  }

  #registerAgents(entries: PendingBatch["agents"]): void {
    const isExtension = (agent: AgentLike<Output.Output>): boolean => {
      const meta = (agent as { [AGENT_META]?: AgentMeta })[AGENT_META];
      return meta?.root !== undefined && meta.root !== agent;
    };
    const ordered = [
      ...entries.filter((entry) => !isExtension(entry.value)),
      ...entries.filter((entry) => isExtension(entry.value)),
    ];
    for (const entry of ordered) {
      this.#registerAgentEntry(entry);
    }
  }

  #checkExistingAgent(
    value: AgentLike<Output.Output>,
    root: object,
    id: string,
    explicit: boolean,
    file: string | undefined
  ): boolean {
    const ownPriorId = this.#agentIds.get(value);
    if (ownPriorId !== undefined) {
      if (
        ownPriorId !== id &&
        (explicit || this.agents.get(ownPriorId) === value)
      ) {
        throw new Error(
          `agent already registered as "${ownPriorId}"; cannot also register it as "${id}"${quoteOrigin(file)}; name it explicitly or export it under one name`
        );
      }
      return true;
    }
    const rootPriorId = this.#agentIds.get(root);
    if (rootPriorId === undefined) {
      return false;
    }
    if (root !== value) {
      this.#agentIds.set(value, rootPriorId);
      return true;
    }
    if (
      rootPriorId !== id &&
      (explicit || this.agents.get(rootPriorId) === value)
    ) {
      throw new Error(
        `agent already registered as "${rootPriorId}"; cannot also register it as "${id}"${quoteOrigin(file)}; name it explicitly or export it under one name`
      );
    }
    return true;
  }

  #registerAgentEntry(entry: PendingBatch["agents"][number]): void {
    const { exportKey, file, value } = entry;
    const meta = (value as { [AGENT_META]?: AgentMeta })[AGENT_META];
    const explicit = meta === undefined ? true : meta.explicit;
    const id =
      explicit || exportKey === undefined || exportKey === "default"
        ? value.id
        : exportKey;
    const root = meta?.root ?? value;
    if (this.#checkExistingAgent(value, root, id, explicit, file)) {
      return;
    }
    const digest =
      meta?.digest ??
      sha256HexSync(
        canonicalizeJson([
          "agent",
          id,
          "prompt" in value && typeof value.prompt === "string"
            ? value.prompt
            : "",
        ])
      );
    this.claimAgent(id, digest, file, meta?.define);
    if (!this.agents.has(id)) {
      this.agents.set(id, value);
    }
    this.#agentIds.set(value, id);
    this.#agentIds.set(root, id);
  }

  #registerResources(batch: PendingBatch): void {
    for (const entry of batch.workspaces) {
      this.workspaces.add(entry.value.path);
    }
    for (const entry of batch.sandboxes) {
      this.sandboxes.set(entry.value.id, entry.value);
      if ("mount" in entry.value && isWorkspaceDefinition(entry.value.mount)) {
        this.workspaces.add(entry.value.mount.path);
      }
    }
    for (const entry of batch.artifacts) {
      this.artifacts.set(entry.value.id, entry.value);
    }
    for (const entry of batch.providers) {
      if (this.#seenProviders.has(entry.value.declaration)) {
        continue;
      }
      this.#seenProviders.add(entry.value.declaration);
      this.provide(entry.value.plugin, entry.file);
    }
  }

  #registerObservers(entries: PendingBatch["observers"]): void {
    for (const entry of entries) {
      if (this.#seenObservers.has(entry.value)) {
        continue;
      }
      this.#seenObservers.add(entry.value);
      const meta = (
        entry.value as unknown as { [OBSERVER_META]: ObserverMeta }
      )[OBSERVER_META];
      const inferredKey =
        entry.exportKey !== undefined && entry.exportKey !== "default"
          ? entry.exportKey
          : undefined;
      const name = meta.explicitName
        ? entry.value.name
        : (inferredKey ?? entry.value.name);
      if (name.trim() === "") {
        throw new TypeError(
          "observe: name this observer: pass `{ name }`, export it as a named constant, or give the handler a function name"
        );
      }
      this.observe({
        handler: meta.handler,
        name: name.trim(),
        source: meta.source,
        ...(meta.concurrency === undefined
          ? {}
          : { concurrency: meta.concurrency }),
        ...(meta.retries === undefined ? {} : { retries: meta.retries }),
        ...(meta.timeout === undefined ? {} : { timeout: meta.timeout }),
        ...(meta.types === undefined ? {} : { types: meta.types }),
      });
    }
  }

  #registerSchedules(entries: PendingBatch["schedules"]): void {
    for (const entry of entries) {
      this.#registerScheduleEntry(entry);
    }
  }

  #registerScheduleEntry(entry: PendingBatch["schedules"][number]): void {
    if (this.#seenSchedules.has(entry.value)) {
      return;
    }
    this.#seenSchedules.add(entry.value);
    const meta = (entry.value as { [SCHEDULE_META]?: ScheduleMeta })[
      SCHEDULE_META
    ];
    if (meta?.callback === true && !this.#definitionNames.has(meta.target)) {
      this.#registerDefinitionEntry({
        value: meta.target,
        ...(entry.file === undefined ? {} : { file: entry.file }),
      });
    }
    const workflow = this.#resolveScheduleTarget(
      "schedule()",
      entry.value.workflow,
      meta?.target
    );
    const inputData = entry.value.input;
    const key = this.uniqueKey(scheduleKeyBase(workflow, inputData));
    const label =
      inputData === null
        ? workflow
        : `${workflow} ${JSON.stringify(inputData)}`;
    this.schedule({
      input: inputData,
      key,
      kind: "schedule",
      label,
      ...(entry.value.registeredAt === undefined
        ? {}
        : { registeredAt: entry.value.registeredAt }),
      trigger: entry.value.trigger,
      workflow,
    });
  }

  #resolveScheduleTarget(
    word: string,
    workflow: string,
    target: AnyDefinition | undefined
  ): string {
    if (target !== undefined) {
      this.#scheduleTargets.add(target);
    }
    const resolved =
      workflow === "" && target !== undefined
        ? (this.#definitionNames.get(target) ?? "")
        : workflow;
    if (resolved !== "") {
      return resolved;
    }
    const kind = target?.kind ?? "workflow";
    const hint =
      target?.nameHint ??
      `give it one: ${kind}("name") or export it as a named constant`;
    throw new Error(`${word}: this ${kind} has no name; ${hint}`);
  }

  #monitorLaunch(handler: MonitorRecord["handler"]): Launch | undefined {
    if (typeof handler === "function" || isLaunch(handler)) {
      return;
    }
    const { definition, input } = launchValues(handler, "monitor().do()");
    return {
      input,
      workflow: this.#resolveScheduleTarget(
        "monitor().do()",
        definition.name ?? "",
        definition
      ),
    };
  }

  #registerMonitors(entries: PendingBatch["monitors"]): void {
    for (const entry of entries) {
      if (this.#seenMonitors.has(entry.value)) {
        continue;
      }
      this.#seenMonitors.add(entry.value);
      const meta = (entry.value as { [MONITOR_META]?: MonitorMeta })[
        MONITOR_META
      ];
      const key =
        meta?.explicitKey === false
          ? this.uniqueKey(entry.value.key)
          : entry.value.key;
      const launch = this.#monitorLaunch(entry.value.handler);
      this.monitor({
        ...entry.value,
        ...(launch === undefined ? {} : { handler: launch }),
        key,
      });
    }
  }

  define(
    definition: AnyDefinition,
    inferred = false,
    registration?: { readonly name?: string; readonly origin?: string }
  ): void {
    const name = registration?.name ?? definition.name;
    if (name === undefined) {
      return;
    }
    const origin = registration?.origin ?? definition.origin;
    const taken = this.definitions.get(name);
    const takenOrigin = this.#definitionOrigins.get(name) ?? taken?.origin;
    if (taken && (inferred || this.#inferred.has(name))) {
      throw new Error(
        `"${name}" already registered${quoteOrigin(takenOrigin)}; the name comes from an export${quoteOrigin(origin)}; rename one or name it explicitly`
      );
    }
    if (taken) {
      throw new Error(
        `"${name}" already registered${quoteOrigin(takenOrigin)}; second registration${quoteOrigin(origin)}`
      );
    }
    this.definitions.set(name, definition);
    this.#definitionNames.set(definition, name);
    if (origin !== undefined) {
      this.#definitionOrigins.set(name, origin);
    }
    if (inferred) {
      this.#inferred.add(name);
    }
  }

  provide(
    provider: ProviderPlugin,
    origin: string | undefined,
    implicit = false
  ): void {
    const { id } = provider;
    if (DEFAULT_PROVIDER_IDS.has(id)) {
      if (DEFAULT_PROVIDER in provider) {
        return;
      }
      throw new Error(
        `provider "${id}" is one Marbles provides by default; define your own under another id${quoteOrigin(origin)}`
      );
    }
    if (
      this.providers.get(id) === provider &&
      (implicit || this.#implicitProviders.delete(provider))
    ) {
      return;
    }
    if (this.providers.has(id)) {
      throw new Error(
        `provider "${id}" already defined${quoteOrigin(this.#providerOrigins.get(id))}; second definition${quoteOrigin(origin)}`
      );
    }
    if (implicit) {
      this.#implicitProviders.add(provider);
    }
    this.providers.set(id, provider);
    this.#providerOrigins.set(id, origin);
  }

  schedule(record: Schedule): void {
    if (this.#keyTaken(record.key)) {
      throw new Error(`schedule "${record.key}" already registered`);
    }
    this.schedules.set(record.key, record);
  }

  monitor(record: MonitorRecord): void {
    if (this.#keyTaken(record.key)) {
      throw new Error(
        `monitor "${record.key}": a schedule or monitor of that name is already registered; give each its own name`
      );
    }
    this.monitors.set(record.key, record);
  }

  observe(observer: DeclaredObserver): void {
    if (
      this.observers.some(
        (other) =>
          other.source === observer.source && other.name === observer.name
      )
    ) {
      throw new Error(
        `observe: an observer of ${String(sourceKey(observer.source))} named "${observer.name}" is already declared; give each its own name`
      );
    }
    this.observers.push(observer);
  }

  agentEntries(): readonly {
    readonly id: string;
    readonly model?: string;
    readonly provider?: string;
  }[] {
    return [...this.agents.entries()].map(([id, { model, provider }]) => ({
      id,
      ...(model === undefined ? {} : { model }),
      ...(provider === undefined ? {} : { provider }),
    }));
  }

  observerEntries(): readonly {
    readonly name: string;
    readonly source: string;
    readonly types?: readonly string[];
  }[] {
    return this.observers.map(({ name, source, types }) => ({
      name,
      source: sourceKey(source) ?? String(source.description),
      ...(types === undefined ? {} : { types: [...types] }),
    }));
  }

  #keyTaken(key: string): boolean {
    return this.schedules.has(key) || this.monitors.has(key);
  }

  uniqueKey(base: string): string {
    if (!this.#keyTaken(base)) {
      return base;
    }
    for (let n = 2; ; n += 1) {
      const candidate = `${base}-${String(n)}`;
      if (!this.#keyTaken(candidate)) {
        return candidate;
      }
    }
  }

  claimAgent(
    id: string,
    digest: string,
    origin: string | undefined,
    define?: object
  ): void {
    const claimed = this.#agents.get(id);
    if (claimed && claimed.digest !== digest) {
      throw new Error(
        `agent "${id}" already declared${quoteOrigin(claimed.origin)} with a different prompt or definition function${quoteOrigin(origin)}; rename one or name it explicitly`
      );
    }
    if (claimed?.define && claimed.define !== define) {
      throw new Error(
        `agent "${id}" already declared by another function${quoteOrigin(claimed.origin)}${quoteOrigin(origin)}; an agent declared with a function is identified by its export or its source, not by the values it closes over, so these two would share approvals and triggers. Export each with its own name`
      );
    }
    this.#agents.set(id, claimed ?? { define, digest, origin });
  }

  claimId(kind: string): string {
    const next = (this.#counters.get(kind) ?? 0) + 1;
    this.#counters.set(kind, next);
    return `${kind}#${next}`;
  }

  reset(): void {
    this.pools.clear();
    this.filePools.clear();
    this.agents.clear();
    this.artifacts.clear();
    this.budgets.clear();
    this.definitions.clear();
    this.schedules.clear();
    this.warnings.length = 0;
    this.monitors.clear();
    this.observers.length = 0;
    this.providers.clear();
    this.providerEntries.length = 0;
    this.sandboxes.clear();
    this.#defaults = {};
    this.#defaultsFile = undefined;
    this.#defaultsSource = undefined;
    this.#providerOrigins.clear();
    this.#budgetOrigins.clear();
    this.workspaces.clear();
    this.#counters.clear();
    this.#inferred.clear();
    this.#definitionNames.clear();
    this.#definitionOrigins.clear();
    this.#nestedDefinitions.clear();
    this.#structuralIdentities.clear();
    this.#agentIds.clear();
    this.#seenBudgets.clear();
    this.#seenConfigs.clear();
    this.#seenMonitors.clear();
    this.#seenObservers.clear();
    this.#seenProviders.clear();
    this.#implicitProviders.clear();
    this.#seenSchedules.clear();
    this.#scheduleTargets.clear();
    this.#agents.clear();
  }
}

export function collectCatalog(input: CollectInput): Catalog {
  return Catalog.collect(input);
}
