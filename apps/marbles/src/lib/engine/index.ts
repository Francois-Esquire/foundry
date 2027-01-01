import type { ApprovalHook, RuntimeMode } from "@foundry/agents/harness";
import type { Skill } from "@foundry/agents/skills";
import type { SessionStore } from "@foundry/agents/store";
import type { ArtifactSubstrate } from "@foundry/artifacts";
import type { Authorization } from "@foundry/authorization";
import type { AuthorizationStore } from "@foundry/authorization/store";
import { withAbort } from "@foundry/lib/abort";
import type { ProcessIdentity } from "@foundry/lib/process-identity";
import type { Models } from "@foundry/models";
import type { RecoverySummary } from "@foundry/queue";
import type { QueueStoreService } from "@foundry/queue/store";
import type { Containers } from "@foundry/sandbox";
import type { ContainerStore } from "@foundry/sandbox/store";
import type { TaskStore } from "@foundry/tasks";
import { createUsage, type Usage } from "@foundry/usage";
import type { PriceFeed } from "@foundry/usage/pricing";
import type { ChannelMessage } from "@foundry/workflows/channels";
import type { BaseContext } from "@foundry/workflows/executable";
import type { Output } from "ai";
import { AutomationService } from "~/lib/automation";
import { configuredMonitorUrl } from "~/lib/automation/configured";
import type { AutomationStore } from "~/lib/automation/store";
import type { CommandSite, Exec } from "~/lib/commands";
import type { AnyDefinition } from "~/lib/definitions";
import type { Bindings } from "~/lib/definitions/bindings";
import type {
  DefinitionEntry,
  DefinitionRegistration,
  MonitorRecord,
} from "~/lib/definitions/registry";
import type {
  AgentLike,
  SkillSet,
  WorkspaceGit,
} from "~/lib/definitions/types";
import { EngineDefinitions } from "~/lib/engine/definitions";
import {
  agentsOf,
  authorizationOf,
  bindingsOf,
  contextOf,
  interactionsOf,
  recordedIn,
  sessionListing,
  storedScopes,
  storesOf,
} from "~/lib/engine/setup";
import type { ObserveOptions } from "~/lib/events";
import { Delivery } from "~/lib/events";
import type { WorkspaceRecords } from "~/lib/events/records";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import {
  type Handler,
  type MarblesEvent,
  type Source,
  sourceKey,
  WORKTREES,
  type WorktreeEvent,
} from "~/lib/events/source";
import type { ExecutionRun, ExecutionRuns, PoolConfig } from "~/lib/executions";
import { Executions } from "~/lib/executions";
import type { FeedPublisher } from "~/lib/feed";
import { feedPublisher } from "~/lib/feed";
import type { FeedAnswer, FeedAnswerOptions } from "~/lib/feed/entry";
import type { FeedReader } from "~/lib/feed/read";
import { feedReader } from "~/lib/feed/read";
import type { AgentsDeps, AgentsManager } from "~/lib/managers/agents";
import { ArtifactsManager } from "~/lib/managers/artifacts";
import { harnessOf } from "~/lib/managers/cli-harnesses";
import type { RunQuery, RunsSource, RunView } from "~/lib/managers/runs";
import { engineRuns } from "~/lib/managers/runs";
import { isStrictAncestorPath } from "~/lib/managers/sandbox-policy";
import {
  type CopyOnWriteStager,
  type SandboxesDeps,
  SandboxesManager,
  type WorkspaceMaterialization,
} from "~/lib/managers/sandboxes";
import type { WorkspaceCatalogue } from "~/lib/managers/workspaces";
import { WorkspacesManager } from "~/lib/managers/workspaces";
import type { ProviderConfiguration } from "~/lib/providers";
import {
  CrashRecovery,
  type CrashRecoveryOptions,
  type RecoveryReport,
} from "~/lib/recovery";
import type { OwnerLiveness } from "~/lib/recovery/liveness";
import { PORTABLE_OWNER_LIVENESS, verdictsOf } from "~/lib/recovery/liveness";
import type { DefinitionLaunch, Launched, LaunchOptions } from "~/lib/runs";
import { idempotencyKeyOf, Launcher } from "~/lib/runs";
import type { ExecutionContext } from "~/lib/runs/context";
import type {
  EnvironmentOutcome,
  ExecutionDefaults,
} from "~/lib/runs/environment";
import type { RunOutputSink } from "~/lib/runs/output";
import type { Factory, RunQueueOptions } from "~/lib/runs/queue";
import { QueuedWorkflows } from "~/lib/runs/queued";
import {
  type RunRecord,
  readLeaseOwners,
  readStoredRun,
  readStoredRuns,
} from "~/lib/runs/records";
import type { ReadonlyRunScopes, RunScope } from "~/lib/runs/scope";
import { RunScopes } from "~/lib/runs/scope";
import type { StepInput } from "~/lib/runs/step-work";
import {
  openRunStore,
  type RunStore,
  TERMINAL_RUN_STATUSES,
} from "~/lib/runs/store";
import type { TaskDefinition } from "~/lib/runs/tasks";
import type { SandboxSetup } from "~/lib/sandbox";
import type { ActivityStore } from "~/lib/sandbox/activities";
import { HarnessActivities } from "~/lib/sandbox/activities";
import type { HarnessInteractions } from "~/lib/sandbox/interactions";
import type { TriggerStore } from "~/lib/schedule/store";
import type { Schedule } from "~/lib/schedule/triggers";
import type { LogLevel, LogOrigin } from "~/lib/shared/log";
import type { UsageRecords } from "~/lib/usage";
import { UsageLedger, withRecovered } from "~/lib/usage";
import type { ReconciledRun } from "~/lib/usage/evidence";
import { UsageEvidence } from "~/lib/usage/evidence";
import type { UsageStore } from "~/lib/usage/store";

export interface CatalogIdentity {
  agentIdOf(agent: AgentLike<Output.Output>): string | undefined;
  agentNames?(): ReadonlySet<string>;
  structuralIdentityOf(definition: AnyDefinition): string | undefined;
  readonly workspaces?: ReadonlySet<string>;
}

export interface EngineOptions {
  readonly activityStore?: ActivityStore;
  readonly artifacts: ArtifactSubstrate;
  readonly askable?: boolean;
  readonly authorization?: Authorization;
  readonly authorizationStore?: AuthorizationStore;
  readonly autoApprovalHook?: ApprovalHook;
  readonly automationStore?: AutomationStore;
  readonly catalog?: CatalogIdentity;
  readonly changeRetention?: number;
  readonly commandRunner?: (site: CommandSite) => Exec;
  readonly containerRows?: Pick<ContainerStore, "list">;
  readonly containers: Containers | (() => Promise<Containers>);
  readonly createMcpClient?: AgentsDeps["createMcpClient"];
  /** @internal */
  readonly createQueueClient?: RunQueueOptions["createClient"];
  readonly cwd?: string;
  readonly dataDir?: string;
  readonly defaults?: ExecutionDefaults;
  readonly ensureWorktreeDir?: (path: string) => void;
  readonly environment?: Readonly<Record<string, string>>;
  readonly git?: {
    readonly run?: (cwd: string, args: readonly string[]) => Promise<string>;
  };
  readonly gitAt?: (root: string) => WorkspaceGit | undefined;
  readonly handlerTimeout?: number;
  readonly home?: string;
  readonly ignoreWorkflowRetry?: boolean;
  readonly leaseTtlMs?: number;
  readonly liveness?: OwnerLiveness;
  readonly log?: (level: LogLevel, message: string, origin: LogOrigin) => void;
  readonly models: Models;
  readonly onTrustWorktreeRoot?: (root: string) => void;
  readonly outputSink?: RunOutputSink;
  readonly parentScope?: () => string | undefined | Promise<string | undefined>;
  readonly pools?: Readonly<Record<string, PoolConfig>>;
  readonly priceFeed?: PriceFeed;
  readonly print?: (line: string) => void;
  readonly promptSources?: AgentsDeps["promptSources"];
  readonly providers?: ProviderConfiguration;
  readonly providerUsage?: Usage;
  readonly readFeedMedia?: (path: string) => Promise<Uint8Array>;
  readonly records?: WorkspaceRecords;
  readonly recoveryIntervalMs?: number;
  readonly resolveFeedMedia?: (path: string, root: string) => string;
  readonly root: string;
  readonly runs?: RunStore;
  readonly runtimeModeCeiling?: RuntimeMode;
  readonly sandboxAuthMounts?: SandboxesDeps["extraMounts"];
  readonly sandboxSetup?: SandboxSetup;
  readonly sessions: SessionStore;
  readonly skills?: (set?: SkillSet, workspace?: string) => Promise<Skill[]>;
  readonly spawned?: string;
  readonly stageCopyOnWrite?: CopyOnWriteStager;
  readonly stopOrphans?: CrashRecoveryOptions["stopOrphans"];
  readonly triggers?: TriggerStore;
  readonly usageStore?: UsageStore;
  readonly workspaceId: string;
  readonly workspaceMaterialization?: WorkspaceMaterialization;
  readonly workspaces?: WorkspaceCatalogue;
  readonly worktrees?: string;
}

function createSandboxesManager(
  options: EngineOptions,
  containers: Containers | (() => Promise<Containers>),
  root: string,
  trustMount: (sourcePath: string) => Promise<void>
): SandboxesManager {
  return new SandboxesManager({
    containers:
      typeof containers === "function"
        ? containers
        : () => Promise.resolve(containers),
    ...(options.sandboxAuthMounts === undefined
      ? {}
      : { extraMounts: options.sandboxAuthMounts }),
    root,
    ...(options.stageCopyOnWrite === undefined
      ? {}
      : { stageCopyOnWrite: options.stageCopyOnWrite }),
    trustMount,
    ...(options.workspaceMaterialization === undefined
      ? {}
      : { workspaceMaterialization: options.workspaceMaterialization }),
  });
}

export class Engine {
  readonly activities: HarnessActivities;
  readonly agents: AgentsManager;
  readonly artifacts: ArtifactsManager;
  readonly authorization: Authorization;
  readonly automations: AutomationService;
  readonly bindings: Bindings;
  readonly context: ExecutionContext;
  readonly dataDir: string | undefined;
  readonly executions: ExecutionRuns;
  readonly feed: FeedReader;
  readonly interactions: HarnessInteractions;
  readonly models: Models;
  readonly priceFeed: PriceFeed | undefined;
  readonly providers: ProviderConfiguration | undefined;
  readonly providerUsage: Usage;
  readonly root: string;
  readonly sandboxes: SandboxesManager;
  readonly scopes: ReadonlyRunScopes;
  readonly sessions: SessionStore;
  readonly triggers: TriggerStore;
  readonly usage: UsageLedger;
  readonly taskStore: TaskStore;
  readonly workspaceId: string;
  readonly workspaces: WorkspacesManager;
  readonly worktrees: string;

  readonly #askable: boolean;
  #catalog: CatalogIdentity | undefined;
  readonly #createQueueClient: RunQueueOptions["createClient"] | undefined;
  readonly #evidence: UsageEvidence;
  readonly #leaseTtlMs: number | undefined;
  readonly #recoveryIntervalMs: number | undefined;
  #recoverySweep: ReturnType<typeof setTimeout> | undefined;
  readonly #liveness: OwnerLiveness | undefined;
  readonly #outputSink: RunOutputSink | undefined;
  readonly #publisher: FeedPublisher;
  readonly #feedEntries: Pick<ArtifactSubstrate, "get">;
  readonly #print: (line: string) => void;
  readonly #definitions: EngineDefinitions;
  readonly #scopes: RunScopes;
  readonly #executions: Executions;
  readonly #crashRecovery: CrashRecovery;
  #lastRecovery: RecoveryReport | undefined;
  readonly #launcher: Launcher;
  readonly #records: WorkspaceRecords;
  readonly #runs: RunStore;
  readonly #usageStore: UsageStore;
  readonly #automationStore: AutomationStore;
  readonly #delivery: Delivery;
  readonly #runsSource: RunsSource = {
    declaredName: (definition) => this.#definitions.declaredName(definition),
    enqueue: (definition, input, options) =>
      this.enqueueDefinition(definition, input, options),
    execution: (runId) => this.executions.get(runId),
    named: (name) => this.definition(name),
    nameOf: (name) => this.#definitions.nameOf(name),
    resultOf: (runId) => this.#resultOf(runId),
    stored: (runId) =>
      this.#running === undefined
        ? Promise.resolve(undefined)
        : readStoredRun(this.#running.store, runId),
    storedAll: () =>
      this.#store === undefined
        ? Promise.resolve([])
        : readStoredRuns(this.#store),
    structuralIdentityOf: (definition) =>
      this.#catalog?.structuralIdentityOf(definition),
  };
  #running: QueuedWorkflows | undefined;
  #store: QueueStoreService | undefined;
  #phase: "new" | "starting" | "started" | "failed" | "stopping" = "new";
  #starting: Promise<this> | undefined;
  #stopping: Promise<void> | undefined;
  #escalateStop: ((cancel: boolean, graceMs?: number) => void) | undefined;
  #retiring = false as boolean;
  #disposing: Promise<void> | undefined;
  readonly #unwatch: () => void;
  readonly #unwatchRecords: () => void;
  readonly #prices: PriceFeed | undefined;

  static worktreesFor(dataDir: string): string {
    return joinPath(dataDir, "worktrees");
  }

  static persistence(options: Pick<EngineOptions, "dataDir" | "spawned">): {
    readonly dataDir?: string;
    readonly spawned?: string;
  } {
    const { dataDir, spawned } = options;
    return {
      ...(dataDir === undefined ? {} : { dataDir }),
      ...(spawned === undefined ? {} : { spawned }),
    };
  }

  private static resolveProviderUsage(
    options: EngineOptions,
    prices: PriceFeed | undefined
  ): Usage {
    if (
      options.providers !== undefined &&
      options.providerUsage !== undefined &&
      options.providers.usage !== options.providerUsage
    ) {
      throw new Error(
        "Engine received both providers and a separate providerUsage; pass usage to ProviderConfiguration instead."
      );
    }
    return (
      options.providerUsage ??
      options.providers?.usage ??
      createUsage(prices === undefined ? {} : { catalog: prices.current })
    );
  }

  constructor(options: EngineOptions) {
    const { models, root, sessions, workspaceId } = options;
    const { dataDir, spawned } = Engine.persistence(options);
    const print = options.print ?? (() => undefined);
    const askable = options.askable ?? false;
    const { containers } = options;
    this.models = models;
    this.priceFeed = options.priceFeed;
    this.#prices = options.priceFeed;
    this.providers = options.providers;
    this.providerUsage = Engine.resolveProviderUsage(options, this.#prices);
    this.#unwatch =
      options.providers?.watch((problem) => print(`[providers] ${problem}`)) ??
      (() => undefined);
    this.root = root;
    const { automations, runs, triggers, usage } = storesOf(options);
    this.#scopes = new RunScopes(storedScopes(runs), (runId, error) =>
      print(`[run] ${runId} cleanup failed: ${String(error)}`)
    );
    this.scopes = this.#scopes;
    this.#definitions = new EngineDefinitions({
      bindings: () => this.bindings,
      launcher: () => this.#launcher,
      running: () => this.#running,
      scopes: this.#scopes,
    });
    this.sessions = sessions;
    this.dataDir = dataDir;
    this.#automationStore = automations;
    this.triggers = triggers;
    this.#usageStore = usage;
    this.usage = new UsageLedger(usage);
    this.#runs = runs;
    this.#evidence = new UsageEvidence({
      recordedOf: recordedIn(this.#scopes, runs),
      sessions,
      ...sessionListing(sessions, usage),
    });
    this.#catalog = options.catalog;
    const resolveAgentId = (
      agent: AgentLike<Output.Output>
    ): string | undefined => this.#catalog?.agentIdOf(agent);
    const declaredAgents = (): ReadonlySet<string> | undefined =>
      this.#catalog?.agentNames?.();
    this.workspaceId = workspaceId;
    this.context = Object.assign(
      contextOf(
        options,
        spawned,
        () => (this.disposed ? undefined : models),
        () => (this.disposed ? undefined : this.providerUsage),
        resolveAgentId
      ),
      {
        durable: async (
          key: string,
          work: () => unknown | Promise<unknown>
        ) => {
          if (this.#running === undefined) {
            await (this.#phase === "starting" ? this.#starting : this.start());
          }
          return await this.#live().queue.durable.run(
            key,
            work,
            this.bindings,
            this.#scopes
          );
        },
      }
    );
    this.worktrees =
      options.worktrees ??
      (dataDir === undefined ? "" : Engine.worktreesFor(dataDir));
    this.#createQueueClient = options.createQueueClient;
    this.#leaseTtlMs = options.leaseTtlMs;
    this.#recoveryIntervalMs = options.recoveryIntervalMs;
    this.#liveness = options.liveness;
    this.#outputSink = options.outputSink;
    this.#executions = new Executions({
      ...(options.liveness === undefined
        ? {}
        : { ownerIdentity: options.liveness.identity }),
      ...(options.pools === undefined ? {} : { pools: options.pools }),
      removed: (run) => this.#removeRun(run),
      warn: print,
    });
    this.executions = this.#executions;
    this.#launcher = new Launcher({
      agents: (run) => this.agents.forRun(run),
      context: this.context,
      executions: this.#executions,
      print,
      sandbox: (container, signal) => this.sandboxes.adopt(container, signal),
      workflows: {
        cancel: (id, reason) => this.#live().cancel(id, reason),
        dispatch: (name, input, submit) =>
          this.#live().dispatch(name, input, submit),
        has: (name) => this.#definitions.registered(name),
        poolOf: (name) => this.#definitions.poolOf(name),
        retryOf: (name) =>
          options.ignoreWorkflowRetry === true
            ? undefined
            : this.#definitions.retryOf(name),
      },
    });
    this.#records =
      options.records ?? new MemoryWorkspaceRecords({ scope: workspaceId });
    this.#delivery = new Delivery({
      context: this.context,
      handlerTimeout: options.handlerTimeout,
      leaseTtlMs: options.leaseTtlMs,
      parentScope: options.parentScope,
      print,
      records: this.#records,
      retention: options.changeRetention,
    });
    this.#unwatchRecords = this.#records.watch(() => this.#delivery.wake());
    this.taskStore = this.#records.taskStore;
    const catalogue = options.workspaces;
    this.#askable = askable;
    this.#print = print;
    this.#publisher = feedPublisher(
      options.artifacts,
      {
        id: workspaceId,
        name: pathBasename(root),
        root,
      },
      {
        ...(options.liveness === undefined
          ? {}
          : { liveness: options.liveness }),
        ...(options.readFeedMedia === undefined
          ? {}
          : { readMedia: options.readFeedMedia }),
      }
    );
    this.feed = feedReader(options.artifacts);
    this.#feedEntries = options.artifacts;
    this.activities = new HarnessActivities({
      feed: this.#publisher,
      sessions: this.sessions,
      ...(options.activityStore ? { store: options.activityStore } : {}),
    });
    this.#crashRecovery = this.#recoveryOf(options, print);
    this.automations = new AutomationService({
      allowHttp: configuredMonitorUrl(this.#definitions.registry),
      registry: this.#definitions.registry,
      store: automations,
    });
    this.authorization = authorizationOf(options);
    this.interactions = interactionsOf(
      options,
      this.#publisher,
      this.authorization
    );
    const sandboxes = createSandboxesManager(
      options,
      containers,
      root,
      (sourcePath) =>
        this.#trustWorktreeMount(sourcePath, options.onTrustWorktreeRoot)
    );
    this.sandboxes = sandboxes;
    this.agents = agentsOf(options, {
      activities: this.activities,
      agentIdOf: resolveAgentId,
      authorization: this.authorization,
      automations: this.automations,
      ...(this.#prices === undefined ? {} : { catalog: this.#prices.current }),
      context: this.context,
      declaredAgents,
      executions: this.#executions,
      interactions: this.interactions,
      sandboxes,
      usage: this.usage,
    });
    this.artifacts = new ArtifactsManager({
      artifacts: options.artifacts,
      workspaceId,
    });
    const emitWorktreeEvent = (event: WorktreeEvent): Promise<void> =>
      this.#emitWorktreeEvent(event);
    this.workspaces = new WorkspacesManager({
      ...(catalogue === undefined ? {} : { catalogue }),
      context: this.context,
      ...(options.ensureWorktreeDir === undefined
        ? {}
        : { ensureDir: options.ensureWorktreeDir }),
      ...(options.gitAt === undefined ? {} : { gitAt: options.gitAt }),
      onWorktreeEvent: emitWorktreeEvent,
      root,
      ...(this.worktrees === "" ? {} : { worktreeHome: this.worktrees }),
    });
    this.bindings = bindingsOf(options, {
      agents: this.agents,
      artifacts: this.artifacts,
      ...(catalogue === undefined ? {} : { catalogue }),
      context: this.context,
      emitWorktreeEvent,
      print,
      runs: this.#runsSource,
      sandboxes: this.sandboxes,
      triggers: this.triggers,
      trustWorktreeRoot: (canonicalRoot) =>
        this.#trustVerifiedWorktreeRoot(
          canonicalRoot,
          options.onTrustWorktreeRoot
        ),
      workspaces: this.workspaces,
    });
  }

  async #selfWorktreeRoot(): Promise<string | undefined> {
    const repoGit = this.workspaces.gitAt(this.root);
    if (repoGit === undefined) {
      return undefined;
    }
    try {
      return (await repoGit.openWorktree(this.root)).root;
    } catch {
      return undefined;
    }
  }

  async #trustVerifiedWorktreeRoot(
    canonicalRoot: string,
    onTrust?: (canonicalRoot: string) => void
  ): Promise<void> {
    if (isStrictAncestorPath(canonicalRoot, this.root)) {
      return;
    }
    const selfRoot = await this.#selfWorktreeRoot();
    if (selfRoot !== undefined && canonicalRoot === selfRoot) {
      return;
    }
    onTrust?.(canonicalRoot);
  }

  async #trustWorktreeMount(
    sourcePath: string,
    onTrust?: (canonicalRoot: string) => void
  ): Promise<void> {
    const repoGit = this.workspaces.gitAt(this.root);
    if (repoGit === undefined) {
      return;
    }
    try {
      const opened = await repoGit.openWorktree(sourcePath, {
        sameRepository: true,
      });
      await this.#trustVerifiedWorktreeRoot(opened.root, onTrust);
    } catch {
      // Not a linked/primary worktree of this repository; leave mount trust unchanged.
    }
  }

  async #emitWorktreeEvent(event: WorktreeEvent): Promise<void> {
    const key = sourceKey(WORKTREES) ?? "worktrees";
    try {
      await this.#records.record?.(key, [event]);
    } catch {
      // Best-effort delivery recording; never abort worktree lifecycle operations.
    }
  }

  #removeRun(run: ExecutionRun): void {
    if (run.kind !== "workflow") {
      return;
    }
    this.#outputSink?.remove(run.id);
    this.#running?.unlisted(run.id);
  }

  get harnesses(): readonly string[] {
    return [
      ...new Set(
        this.models.providers
          .filter((provider) => provider.available)
          .map((provider) =>
            harnessOf(provider.id, this.providers?.executionOf(provider.id))
          )
      ),
    ];
  }

  bindCatalog(catalog: CatalogIdentity): void {
    this.#catalog = catalog;
  }

  define(
    definition: AnyDefinition,
    pool?: string,
    registration?: DefinitionRegistration
  ): void {
    this.#definitions.define(definition, pool, registration);
  }

  has(name: string): boolean {
    return this.#definitions.registry.definitions.has(name);
  }

  definition(name: string): AnyDefinition | undefined {
    return this.#definitions.registry.launchable(name);
  }

  definitions(): readonly DefinitionEntry[] {
    return this.#definitions.registry.entries();
  }

  schedule(record: Schedule): void {
    this.#definitions.registry.schedule(record);
  }

  monitor(record: MonitorRecord): void {
    this.#definitions.monitor(record);
  }

  observe<T extends MarblesEvent>(
    source: Source<T>,
    handler: Handler<T>,
    options: Partial<ObserveOptions> = {}
  ): void {
    const name = options.name ?? handler.name;
    if (name === "") {
      throw new TypeError(
        "observe: give the observer a name (`{ name }`), or a named handler"
      );
    }
    this.#delivery.observe(source, handler, { ...options, name });
  }

  monitors(): ReadonlyMap<string, MonitorRecord> {
    return this.#definitions.registry.monitors;
  }

  register<I, O, X extends BaseContext = BaseContext>(
    name: string,
    factory: Factory<I, O, X>
  ): void {
    if (this.#phase !== "new") {
      throw new Error(`register("${name}"): the engine has already started`);
    }
    this.#definitions.register(name, factory);
  }

  task<I, O>(definition: TaskDefinition<I, O>): void {
    this.#definitions.task(definition);
  }

  #recoveryOf(
    options: EngineOptions,
    print: (line: string) => void
  ): CrashRecovery {
    const { containerRows, liveness, stopOrphans } = options;
    const { spawned } = Engine.persistence(options);
    return new CrashRecovery({
      activities: this.activities,
      artifacts: options.artifacts,
      ...(containerRows === undefined ? {} : { containerRows }),
      containers: () => this.sandboxes.containers(),
      executions: () => this.#executions.list(),
      ...(liveness === undefined ? {} : { liveness }),
      print,
      ...(spawned === undefined ? {} : { spawned }),
      ...(stopOrphans === undefined ? {} : { stopOrphans }),
    });
  }

  start(): Promise<this> {
    if (this.#disposing) {
      return Promise.reject(new Error("the engine was disposed"));
    }
    if (this.#phase !== "new") {
      return Promise.reject(new Error("the engine has already started"));
    }
    this.#phase = "starting";
    this.#starting = this.#start();
    return this.#starting;
  }

  async #start(): Promise<this> {
    const { dataDir } = this;
    const askable = this.#askable;
    const feed = this.#publisher;
    const print = this.#print;
    await this.#listModels();
    let running: QueuedWorkflows | undefined;
    try {
      const store = await openRunStore(this.#runs, (runId) =>
        this.#scopes.get(runId)?.recorded()
      );
      this.#store = store;
      running = await QueuedWorkflows.open({
        askable,
        ...(this.#createQueueClient === undefined
          ? {}
          : { createQueueClient: this.#createQueueClient }),
        dataDir,
        durable: this.#runs.durable,
        executions: this.#executions,
        feed,
        feedEntries: this.#feedEntries,
        follow: (runId, dispatched) => this.#launcher.follow(runId, dispatched),
        ...(this.#leaseTtlMs === undefined
          ? {}
          : { leaseTtlMs: this.#leaseTtlMs }),
        ...(this.#liveness === undefined ? {} : { liveness: this.#liveness }),
        ...(this.#outputSink === undefined
          ? {}
          : { outputSink: this.#outputSink }),
        pools: this.#executions.initialPools(),
        print,
        registered: (name) => this.#definitions.registered(name),
        retiring: () => this.#retiring,
        scopes: this.#scopes,
        store,
      });
      await this.interactions.restore();
      await feed
        .cancelAbandoned()
        .catch((error: unknown) => print(`[feed] ${String(error)}`));
      await running.queue.pause();
      this.#executions.attach(running.queue, running.store);
      await this.#executions.load();
      await this.activities.load({ includeActive: true });
      const pendingRunIds = this.#executions.list().map((run) => run.id);
      if (pendingRunIds.length > 0) {
        await this.activities.load({ runIds: pendingRunIds }, { cache: false });
      }
      this.#running = running;
      await this.#launcher.attach(running.queue);
      this.#definitions.registerAll(running);
      await this.#delivery.start();
      this.#phase = "started";
      const recovery = await this.#crashRecovery.recover(
        async () => (await this.#launcher.recover()).interrupted
      );
      for (const runId of recovery.closed) {
        running.listed(runId);
      }
      await running.queue.resume();
      this.#lastRecovery = recovery.report;
      this.#delivery.wake();
      this.#sweepLater();
    } catch (error) {
      this.#phase = "failed";
      try {
        await this.#delivery.stop();
        this.#executions.detach();
        await running?.stop();
      } finally {
        this.#running = undefined;
        for (const scope of this.#scopes) {
          scope.abort(error);
          await this.#scopes.settle(scope.id, this.#shutdownOutcome(scope));
        }
      }
      throw error;
    }
    return this;
  }

  #shutdownOutcome(scope: RunScope): EnvironmentOutcome {
    return (this.#retiring || this.#runs.durable) && scope.suspended
      ? "suspended"
      : "cancelled";
  }

  #live(): QueuedWorkflows {
    if (!this.#running) {
      throw new Error(
        this.#phase === "stopping"
          ? "engine is stopping"
          : "the engine has not started"
      );
    }
    return this.#running;
  }

  #scopeOf(runId: string) {
    const scope = this.scopes.get(runId);
    if (!scope) {
      throw new Error(`run ${runId} is not running here`);
    }
    return scope;
  }

  async answer(
    entryId: string,
    answer: FeedAnswer,
    options?: FeedAnswerOptions
  ): Promise<void> {
    if (await this.interactions.answer(entryId, answer, options)) {
      return;
    }
    return this.#live().answer(entryId, answer, options);
  }

  cancel(runId: string): Promise<void> {
    return this.#launcher.cancel(runId);
  }

  async launch<O>(
    name: string,
    input: unknown,
    options?: string | LaunchOptions
  ): Promise<Launched<O>> {
    this.#live();
    if (this.#phase !== "started") {
      throw new Error(
        this.#phase === "stopping"
          ? "engine is stopping"
          : "engine has not finished starting"
      );
    }
    return await this.#launcher.launch<O>(
      name,
      input,
      typeof options === "string" ? { triggerId: options } : (options ?? {})
    );
  }

  pause(runId: string, stepId: string, reason?: string): boolean {
    return this.scopes.get(runId)?.pause(stepId, reason) ?? false;
  }

  resume(runId: string, stepId: string, prompt?: string): Promise<void> {
    return this.#live().resume(runId, stepId, prompt);
  }

  async run<O>(
    name: string,
    input: unknown,
    options?: string | LaunchOptions
  ): Promise<O> {
    const launched = await this.launch<O>(name, input, options);
    return launched.result;
  }

  async enqueueDefinition<O>(
    definition: AnyDefinition,
    input: unknown,
    options: DefinitionLaunch = {}
  ): Promise<Launched<O>> {
    const { key } = options;
    if (key !== undefined && (typeof key !== "string" || key.trim() === "")) {
      throw new TypeError("enqueue(): a key must be a non-blank string");
    }
    if (this.disposed) {
      throw new Error("engine is stopping");
    }
    if (this.#phase === "new") {
      await this.start();
    } else if (this.#phase === "starting") {
      await this.#starting;
    }
    const declared = this.#definitions.declaredName(definition);
    if (key !== undefined && declared === undefined) {
      throw new Error(
        `enqueue(): a key is matched by the definition's name, and ${definition.name === undefined ? "this definition has none" : `"${definition.name}" is not a definition this workspace declares`}; declare it by name in the workspace's source to enqueue it with a key`
      );
    }
    const name =
      declared ?? this.#definitions.directName(definition, this.#live());
    return await this.launch<O>(
      name,
      input,
      key === undefined ? {} : { idempotencyKey: idempotencyKeyOf(name, key) }
    );
  }

  async execute<O>(definition: AnyDefinition, input: unknown): Promise<O> {
    const launched = await this.enqueueDefinition<O>(definition, input);
    return launched.result;
  }

  readRun(runId: string): Promise<RunView | null> {
    return engineRuns(this.#runsSource).get(runId);
  }

  readRuns(query?: RunQuery): Promise<readonly RunView[]> {
    return engineRuns(this.#runsSource).list(query);
  }

  #resultOf(runId: string): Promise<unknown> {
    return this.#launcher.resultOf(runId);
  }

  async readUsage(): Promise<UsageRecords> {
    const runs = (await this.runs()).map((record): ReconciledRun => {
      const { timestamps } = record;
      const ended = timestamps.completedAt ?? timestamps.failedAt;
      const unwritten =
        TERMINAL_RUN_STATUSES.has(record.status) &&
        this.#live().following(record.id);
      return {
        active:
          record.status === "queued" ||
          record.status === "running" ||
          unwritten,
        createdAt: timestamps.createdAt,
        definition: record.step,
        ...(ended === null || ended === undefined ? {} : { endedAt: ended }),
        id: record.id,
        status: record.status,
      };
    });
    const found = await this.#evidence.unrecorded(
      await this.usage.read(),
      runs,
      this.workspaceId
    );
    return withRecovered(await this.usage.read(), found);
  }

  get lastRecovery(): RecoveryReport | undefined {
    return this.#lastRecovery;
  }

  runs(): Promise<readonly RunRecord[]> {
    return this.#live().records();
  }

  schedules(): Promise<readonly Schedule[]> {
    return this.automations.schedules();
  }

  steer(runId: string, stepId: string, prompt: string): void {
    this.#scopeOf(runId).steer(stepId, prompt);
  }

  send(runId: string, stepId: string, input: StepInput): void {
    this.#scopeOf(runId).send(stepId, input);
  }

  async retire(
    successor: ProcessIdentity,
    options: { readonly onHanded?: (runId: string) => void } = {}
  ): Promise<{ readonly ended: Promise<void> }> {
    const running = this.#running;
    if (running === undefined) {
      return { ended: Promise.resolve() };
    }
    this.#retiring = true;
    this.#launcher.beginRetiring();
    try {
      for (const runId of await this.#launcher.handOver(successor)) {
        options.onHanded?.(runId);
      }
    } catch (error) {
      this.#print(`[engine] the run queue did not retire: ${String(error)}`);
    }
    await this.#delivery
      .stop({ grace: RETIRE_DELIVERY_GRACE_MS })
      .catch((error: unknown) => {
        this.#print(
          `[engine] the delivery claim was not given up as this engine retires: ${String(error)}`
        );
      });
    return { ended: this.#launcher.idle() };
  }

  #sweepLater(): void {
    const every = this.#recoveryIntervalMs;
    if (every === undefined || this.#phase !== "started") {
      return;
    }
    this.#recoverySweep = setTimeout(() => {
      this.recoverRuns()
        .catch((error: unknown) => this.#print(`[recovery] ${String(error)}`))
        .finally(() => this.#sweepLater());
    }, every);
  }

  async recoverRuns(): Promise<RecoverySummary> {
    const isOwnerGone = verdictsOf(this.#liveness ?? PORTABLE_OWNER_LIVENESS);
    if (this.#recovers() && (await this.#hasLeftRunning(isOwnerGone))) {
      await this.#crashRecovery.clearLeftovers();
    }
    return this.#recovers()
      ? await this.#launcher.recover({ isOwnerGone })
      : { adopted: [], interrupted: [] };
  }

  #recovers(): boolean {
    return (
      this.#running !== undefined &&
      this.#phase === "started" &&
      !this.#retiring
    );
  }

  async #hasLeftRunning(
    isOwnerGone: OwnerLiveness["isGone"]
  ): Promise<boolean> {
    const store = this.#running?.store;
    const owners = store === undefined ? [] : await readLeaseOwners(store);
    return owners.map(isOwnerGone).includes(true);
  }

  stop(options?: {
    readonly cancel?: boolean;
    readonly graceMs?: number;
  }): Promise<void> {
    if (this.#phase === "starting") {
      return (
        this.#starting?.then(
          () => this.stop(options),
          () => undefined
        ) ?? Promise.resolve()
      );
    }
    const cancel = options?.cancel ?? false;
    if (this.#stopping !== undefined) {
      this.#phase = "stopping";
      this.#launcher.close(
        new Error("engine is stopping"),
        cancel ? undefined : { externalOnly: true }
      );
      if (cancel || options?.graceMs !== undefined) {
        this.#escalateStop?.(cancel, options?.graceMs);
      }
      return this.#stopping;
    }
    if (!this.#running) {
      return Promise.resolve();
    }
    this.#phase = "stopping";
    this.#launcher.close(
      new Error("engine is stopping"),
      cancel ? undefined : { externalOnly: true }
    );
    this.#stopping = this.#stop(this.#running, cancel, options?.graceMs);
    return this.#stopping;
  }

  async #cancelRuns(
    running: QueuedWorkflows,
    signal: AbortSignal
  ): Promise<void> {
    this.#launcher.close(new Error("engine is stopping"));
    const errors: unknown[] = [];
    await this.#launcher.cancelPending().catch((error: unknown) => {
      errors.push(error);
    });
    if (!signal.aborted) {
      await running.cancelFollowed(signal).catch((error: unknown) => {
        errors.push(error);
      });
    }
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Failed to cancel runs during stop");
    }
  }

  async #teardown(
    running: QueuedWorkflows,
    deliveryStopped: boolean
  ): Promise<void> {
    const errors: unknown[] = [];
    const run = async (step: () => unknown) => {
      try {
        await step();
      } catch (error) {
        errors.push(error);
      }
    };
    if (!deliveryStopped) {
      await run(() => this.#delivery.stop({ grace: 0 }));
    }
    this.#launcher.close(new Error("engine is stopping"));
    this.#executions.detach();
    await run(() => running.stop());
    this.#running = undefined;
    this.#launcher.detach();
    await run(() => this.#executions.flush());
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Failed to tear down engine");
    }
  }

  async #stop(
    running: QueuedWorkflows,
    cancel: boolean,
    graceMs?: number
  ): Promise<void> {
    clearTimeout(this.#recoverySweep);
    const deadline = new StopDeadline();
    deadline.tighten(graceMs);
    let cancelling: Promise<void> | undefined;
    let ended = false;
    const teardown = new AbortController();
    let deliveryStopped = false;

    const startCancel = (): Promise<void> => {
      cancelling ??= this.#cancelRuns(running, teardown.signal);
      cancelling.catch(() => undefined);
      return cancelling;
    };

    this.#escalateStop = (escalateCancel, nextGraceMs) => {
      if (ended) {
        return;
      }
      deadline.tighten(nextGraceMs);
      if (escalateCancel) {
        startCancel();
      }
    };

    let stopError: unknown;
    let hasStopError = false;
    try {
      if (cancel) {
        await deadline.run(startCancel());
      }
      const deliveryGrace = deadline.remainingMs;
      await deadline.run(
        this.#delivery.stop(
          deliveryGrace === undefined ? {} : { grace: deliveryGrace }
        )
      );
      deliveryStopped = true;
      await deadline.run(this.interactions.close());
      await deadline.run(running.cancelQuestions());
      if (cancelling !== undefined) {
        await deadline.run(cancelling);
      }
      await deadline.run(this.#launcher.idle());
      await deadline.run(running.drain(deadline.remainingMs));
      await deadline.run(running.settle());
      if (cancelling !== undefined) {
        await deadline.run(cancelling);
      }
    } catch (error) {
      stopError = error;
      hasStopError = true;
    } finally {
      ended = true;
      this.#escalateStop = undefined;
      if (cancelling !== undefined) {
        await deadline.run(cancelling).catch((error: unknown) => {
          if (!hasStopError) {
            stopError = error;
            hasStopError = true;
          }
        });
      }
      deadline.clear();
      teardown.abort();
      try {
        await this.#teardown(running, deliveryStopped);
      } catch (error) {
        if (!hasStopError) {
          stopError = error;
          hasStopError = true;
        }
      } finally {
        this.#stopping = undefined;
      }
    }
    if (hasStopError) {
      throw stopError;
    }
  }

  stream(
    runId: string,
    signal?: AbortSignal
  ): ReadableStream<ChannelMessage> | undefined {
    return this.#running?.stream(runId, signal);
  }

  async #listModels(): Promise<void> {
    try {
      if (this.providers === undefined) {
        return;
      }
      for (const problem of await this.providers.refresh()) {
        this.#print(`[providers] ${problem}`);
      }
    } catch (error) {
      this.#print(
        `[providers] ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  dispose(): Promise<void> {
    this.#disposing ??= this.#dispose();
    return this.#disposing;
  }

  get disposed(): boolean {
    return this.#disposing !== undefined;
  }

  async #dispose(): Promise<void> {
    this.#launcher.close(new Error("engine is stopping"));
    const errors: unknown[] = [];
    const close = async (action: () => Promise<void>) => {
      try {
        await action();
      } catch (error) {
        errors.push(error);
      }
    };
    await this.#starting?.catch(() => undefined);
    await close(() => this.stop({ cancel: true }));
    await close(() => this.#delivery.stop());
    for (const scope of this.#scopes) {
      await close(() =>
        this.#scopes.settle(scope.id, this.#shutdownOutcome(scope))
      );
    }
    await close(() => this.#scopes.flushPendingCleanup());
    this.#unwatchRecords();
    await close(() => this.#executions.flush());
    await close(() => this.#records.close());
    await close(() => this.#runs.close());
    await close(() => this.triggers.close());
    await close(() => this.#automationStore.close());
    await close(() => this.interactions.close());
    await close(() => this.workspaces.close());
    await close(() => this.sandboxes.close());
    this.#unwatch();
    this.#prices?.dispose();
    await close(async () => {
      await this.providers?.dispose();
    });
    await close(() => this.agents.close());
    await close(() => this.#usageStore.close());
    if (errors.length > 0) {
      throw new AggregateError(errors, "Failed to dispose the engine");
    }
  }
}

class StopDeadline {
  readonly #controller = new AbortController();
  #at: number | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  get remainingMs(): number | undefined {
    return this.#at === undefined
      ? undefined
      : Math.max(0, this.#at - Date.now());
  }

  tighten(graceMs: number | undefined): void {
    if (graceMs === undefined) {
      return;
    }
    const ms = Math.max(0, graceMs);
    const next = Date.now() + ms;
    if (this.#at !== undefined && this.#at <= next) {
      return;
    }
    this.#at = next;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#controller.abort(new Error("engine stop timed out"));
    }, ms);
  }

  run<T>(work: Promise<T>): Promise<T> {
    return withAbort(work, this.#controller.signal);
  }

  clear(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}

const RETIRE_DELIVERY_GRACE_MS = 1000;
const TRAILING_SEPARATORS = /[\\/]+$/;

function joinPath(base: string, segment: string): string {
  const trimmed = base.replace(TRAILING_SEPARATORS, "");
  return trimmed === "" ? `/${segment}` : `${trimmed}/${segment}`;
}

function pathBasename(path: string): string {
  const trimmed = path.replace(TRAILING_SEPARATORS, "");
  if (trimmed === "") {
    return "";
  }
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return slash === -1 ? trimmed : trimmed.slice(slash + 1);
}
