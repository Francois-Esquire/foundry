import { lstatSync, mkdirSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createNodeMcpClient } from "@foundry/agents/node";
import type { SessionStore } from "@foundry/agents/store";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import type { ArtifactSubstrate } from "@foundry/artifacts";
import { Artifacts } from "@foundry/artifacts";
import { blobFiles } from "@foundry/artifacts/node";
import type { ArtifactStore } from "@foundry/artifacts/store";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import type { AuthorizationStore } from "@foundry/authorization/store";
import { stopOrphans } from "@foundry/lib/node/orphans";
import type { Provider } from "@foundry/models";
import { Models } from "@foundry/models";
import { DEFAULT_POOL } from "@foundry/queue";
import type { Containers, Driver } from "@foundry/sandbox";
import {
  createContainers,
  DEFAULT_SANDBOX_WORKING_DIRECTORY,
  SandboxError,
} from "@foundry/sandbox";
import { resolveHostMountSpecs, stageCopyOnWrite } from "@foundry/sandbox/node";
import type { ContainerStore } from "@foundry/sandbox/store";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createModelsDevFeed, type PriceFeed } from "@foundry/usage/pricing";
import type { WorkspaceStore } from "@foundry/workspaces/store";
import { Catalog } from "~/authoring/catalog";
import {
  dispose,
  hasDefaultRuntime,
  setDefaultRoot,
  setDefaultRuntime,
} from "~/authoring/runtime";
import type { WorkspaceDatabase } from "~/database/managed";
import { defaultWorkspaceDatabase, localParentScope } from "~/database/managed";
import type { StoreDatabase } from "~/database/open";
import { readAutomations } from "~/database/open";
import type { WorkspaceStores } from "~/database/stores";
import { assembleSqliteWorkspaceStores } from "~/database/stores";
import { Engine as PublishedEngine } from "~/entries/engine";
import { installNodeContextRuntime } from "~/host/async-context";
import {
  CLAUDE_SANDBOX_AUTH_MOUNT_ID,
  claudeAuthRoot,
  claudeSandboxAuthMounts,
  foundryRootFrom,
  resolveClaudeSandboxAuthDir,
} from "~/host/claude-sandbox-auth";
import { commandRunner } from "~/host/command";
import {
  isCandidateOutsideRoots,
  prepareCowMountRoot,
  tryPrepareCowMountRoot,
} from "~/host/cow-mounts";
import { environmentSnapshot } from "~/host/environment";
import { readFeedMedia, resolveFeedMedia } from "~/host/feed-media";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import { allowedMountRoots, isTrustedWorktreeMount } from "~/host/mounts";
import { workspacePromptSources } from "~/host/prompt-sources";
import { SANDBOX_HARNESSES } from "~/host/sandbox/credentials";
import { FIRST_PARTY_DRIVERS } from "~/host/sandbox/drivers";
import { prepareSandbox } from "~/host/sandbox/prepare";
import { skillResolver } from "~/host/skills";
import { createGatedUsage } from "~/host/usage-access";
import {
  ensureWorktreeDir,
  localWorkspaces,
  nodeGitAt,
} from "~/host/workspaces";
import { AutomationService } from "~/lib/automation";
import { configuredMonitorUrl } from "~/lib/automation/configured";
import type { AutomationStore } from "~/lib/automation/store";
import { Registry } from "~/lib/definitions/registry";
import type { EngineOptions } from "~/lib/engine";
import { Engine } from "~/lib/engine";
import type { WorkspaceRecords } from "~/lib/events/records";
import { sourceKey } from "~/lib/events/source";
import type { PoolConfig } from "~/lib/executions/record";
import type { WorkspaceMaterialization } from "~/lib/managers/sandboxes";
import { ProviderConfiguration } from "~/lib/providers";
import type { ProviderPlugin } from "~/lib/providers/plugins";
import type { ProviderStore } from "~/lib/providers/store";
import { MemoryProviderStore } from "~/lib/providers/store";
import type { OwnerLiveness } from "~/lib/recovery/liveness";
import type { ExecutionDefaults } from "~/lib/runs/environment";
import type { RunOutputSink } from "~/lib/runs/output";
import type { RunQueueOptions } from "~/lib/runs/queue";
import type { RunStore } from "~/lib/runs/store";
import type { ActivityStore } from "~/lib/sandbox/activities";
import { containerHolder } from "~/lib/sandbox/holders";
import type { TriggerStore } from "~/lib/schedule/store";
import { MemoryTriggerStore } from "~/lib/schedule/store";
import { inTurn } from "~/lib/shared/in-turn";
import type { LogLevel, LogOrigin } from "~/lib/shared/log";
import type { UsageStore } from "~/lib/usage/store";
import {
  artifactBlobsPath,
  defaultWorkspacesDir,
  layout,
  resolveMarblesDir,
} from "~/paths";
import { DEFAULT_PROVIDERS } from "~/providers/defaults";
import { triggersAt } from "~/storage/monitors";
import { FileRunOutputSink } from "~/storage/output";
import { providerStoreAt } from "~/storage/providers";
import { usageAt } from "~/storage/usage";

installNodeContextRuntime();

export const DEFAULT_HOSTED_POOL_LIMIT = 4;

export interface WorkspaceStoreBundle {
  readonly activities?: ActivityStore;
  readonly artifacts?: ArtifactStore;
  readonly authorization?: AuthorizationStore;
  readonly automations?: AutomationStore;
  readonly containers?: ContainerStore;
  readonly providers?: ProviderStore;
  readonly records?: WorkspaceRecords;
  readonly runs?: RunStore;
  readonly sessions?: SessionStore;
  readonly triggers?: TriggerStore;
  readonly usage?: UsageStore;
  readonly workspaces?: WorkspaceStore;
}

export interface CreateEngineOptions {
  readonly artifacts?: string;
  readonly askable?: boolean;
  readonly catalog: Catalog;
  readonly createQueueClient?: RunQueueOptions["createClient"];
  readonly cwd?: string;
  readonly database?: StoreDatabase;
  readonly databaseFile?: string;
  readonly dataDir?: string;
  readonly defaults?: ExecutionDefaults;
  readonly environment?: Readonly<Record<string, string>>;
  readonly home?: string;
  readonly ignoreWorkflowRetry?: boolean;
  readonly leaseTtlMs?: number;
  readonly liveness?: OwnerLiveness;
  readonly log?: (level: LogLevel, message: string, origin: LogOrigin) => void;
  readonly marblesDir?: string;
  readonly outputSink?: RunOutputSink;
  readonly parentScope?: EngineOptions["parentScope"];
  readonly plugins?: readonly ProviderPlugin[];
  readonly pools?: Readonly<Record<string, PoolConfig>>;
  readonly print: (line: string) => void;
  readonly providers?: readonly Provider[];
  readonly recoveryIntervalMs?: number;
  readonly root: string;
  readonly sandboxDriver?: Driver | (() => Promise<Driver>);
  readonly spawned?: string;
  readonly state?: string;
  readonly stores?: WorkspaceStoreBundle;
  readonly workspaceId: string;
  readonly workspaceMaterialization?: WorkspaceMaterialization;
  readonly workspacesDir?: string;
}

function declareDefinitions(target: Engine | Registry, catalog: Catalog): void {
  if (target instanceof Registry) {
    for (const [name, definition] of catalog.definitions) {
      const origin = catalog.originOf(name);
      target.define(definition, {
        name,
        ...(origin === undefined ? {} : { origin }),
      });
    }
    return;
  }
  target.bindCatalog(catalog);
  for (const [name, definition] of catalog.definitions) {
    const origin = catalog.originOf(name);
    target.define(definition, catalog.poolForDefinition(name), {
      name,
      ...(origin === undefined ? {} : { origin }),
    });
  }
}

export function declareCatalog(
  target: Engine | Registry,
  catalog: Catalog
): void {
  declareDefinitions(target, catalog);
  for (const record of catalog.schedules.values()) {
    target.schedule(record);
  }
  for (const record of catalog.monitors.values()) {
    target.monitor(record);
  }
  if (target instanceof Registry) {
    return;
  }
  for (const {
    concurrency,
    handler,
    name,
    retries,
    source,
    timeout,
    types,
  } of catalog.observers) {
    target.observe(source, handler, {
      name,
      ...(concurrency === undefined ? {} : { concurrency }),
      ...(retries === undefined ? {} : { retries }),
      ...(timeout === undefined ? {} : { timeout }),
      ...(types === undefined ? {} : { types }),
    });
  }
}

export interface Triggers {
  readonly automations: AutomationService;
  readonly registry: Registry;
}

export function readTriggers(
  catalog: Catalog,
  {
    marblesDir,
    workspaceId,
  }: Pick<CreateEngineOptions, "marblesDir" | "workspaceId">
): Triggers {
  const registry = new Registry();
  declareCatalog(registry, catalog);
  const automations = new AutomationService({
    allowHttp: configuredMonitorUrl(registry),
    registry,
    store: readAutomations(marblesDir ?? layout().marblesDir, workspaceId),
  });
  return { automations, registry };
}

function artifactsInMemory(): ArtifactSubstrate {
  return new Artifacts({ store: new MemoryArtifactStore() });
}

function artifactsFor(
  stores: WorkspaceStores | undefined,
  injected: ArtifactStore | undefined,
  options: CreateEngineOptions
): Pick<EngineOptions, "artifacts"> {
  const { artifacts: dir } = options;
  if (injected !== undefined) {
    return {
      artifacts: new Artifacts({
        ...(dir === undefined
          ? {}
          : { files: blobFiles(artifactBlobsPath(dir)) }),
        store: injected,
      }),
    };
  }
  if (stores === undefined) {
    return { artifacts: artifactsInMemory() };
  }
  return {
    artifacts: new Artifacts({
      ...(dir === undefined
        ? {}
        : { files: blobFiles(artifactBlobsPath(dir)) }),
      store: stores.artifacts,
    }),
  };
}

function pluginsFor({
  catalog,
  plugins = DEFAULT_PROVIDERS,
}: CreateEngineOptions): readonly ProviderPlugin[] {
  const chosen = new Map(plugins.map((plugin) => [plugin.id, plugin]));
  for (const plugin of catalog.providers.values()) {
    const taken = chosen.get(plugin.id);
    if (taken !== undefined && taken !== plugin) {
      throw new Error(
        `provider "${plugin.id}" is defined by the workspace's source and is also one of the engine's own plugins; keep one of them`
      );
    }
    chosen.set(plugin.id, plugin);
  }
  return [...chosen.values()];
}

function providerStoreFor(options: CreateEngineOptions): ProviderStore {
  if (options.stores?.providers) {
    return options.stores.providers;
  }
  const directory = options.state ?? options.marblesDir;
  if (directory) {
    return providerStoreAt(directory);
  }
  if (options.stores || options.database) {
    return new MemoryProviderStore();
  }
  return providerStoreAt(layout().marblesDir);
}

function modelsFor(options: CreateEngineOptions): {
  readonly models: Models;
  readonly priceFeed: PriceFeed;
  readonly providers: ProviderConfiguration;
} {
  const models = new Models();
  const environment = options.environment ?? environmentSnapshot();
  const modelsDevUrl = Object.hasOwn(environment, "FOUNDRY_MODELS_DEV_URL")
    ? environment.FOUNDRY_MODELS_DEV_URL
    : undefined;
  const priceFeed = createModelsDevFeed(
    modelsDevUrl === undefined ? {} : { url: modelsDevUrl }
  );
  const fixed = options.providers;
  const usage = createGatedUsage({
    catalog: priceFeed.current,
    ...(options.databaseFile === undefined
      ? {}
      : { databaseFile: options.databaseFile }),
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    environment,
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(options.marblesDir === undefined
      ? {}
      : { marblesDir: options.marblesDir }),
    root: options.root,
    workspaceId: options.workspaceId,
  });
  const budgets = [...options.catalog.budgets.values()].map((item) => ({
    account: item.materialize(environment),
    providers: item.providers,
  }));
  const providers = new ProviderConfiguration({
    ...(budgets.length > 0 ? { budgets } : {}),
    environment,
    ...(fixed ? { fixed } : {}),
    declared: options.catalog.providerEntries,
    liveEnv: () => process.env,
    models,
    plugins: pluginsFor(options),
    store: providerStoreFor(options),
    usage,
    ...(options.dataDir
      ? {
          workspace: {
            dir: options.dataDir,
            id: options.workspaceId,
            root: options.root,
          },
        }
      : {}),
  });
  if (providers.configured) {
    providers.load();
  }
  return { models, priceFeed, providers };
}

function injectedRecords(injected: WorkspaceStoreBundle) {
  return {
    ...(injected.activities === undefined
      ? {}
      : { activityStore: injected.activities }),
    ...(injected.authorization === undefined
      ? {}
      : { authorizationStore: injected.authorization }),
    ...(injected.automations === undefined
      ? {}
      : { automationStore: injected.automations }),
    ...(injected.records === undefined ? {} : { records: injected.records }),
    ...(injected.runs === undefined ? {} : { runs: injected.runs }),
    ...(injected.sessions === undefined ? {} : { sessions: injected.sessions }),
    ...(injected.triggers === undefined ? {} : { triggers: injected.triggers }),
    ...(injected.usage === undefined ? {} : { usageStore: injected.usage }),
  };
}

function recordsFor(
  dataDir: string | undefined,
  injected: WorkspaceStoreBundle | undefined,
  { root, workspaceId, state, marblesDir }: CreateEngineOptions,
  assembled: ReturnType<typeof assembleSqliteWorkspaceStores> | undefined
): Pick<
  EngineOptions,
  | "activityStore"
  | "authorizationStore"
  | "automationStore"
  | "records"
  | "runs"
  | "sessions"
  | "triggers"
  | "usageStore"
> & {
  readonly own?: WorkspaceDatabase;
} {
  const overrides = injected === undefined ? {} : injectedRecords(injected);
  const directory = state ?? marblesDir;
  if (directory && !dataDir && !assembled) {
    return {
      sessions: new MemorySessionStore(),
      triggers: triggersAt(directory, workspaceId),
      usageStore: usageAt(directory, workspaceId),
      ...overrides,
    };
  }
  if (assembled !== undefined) {
    return {
      authorizationStore: assembled.authorization,
      automationStore: assembled.automations,
      records: assembled.records,
      runs: assembled.runs,
      sessions: assembled.sessions,
      ...(directory
        ? {
            triggers: triggersAt(
              directory,
              workspaceId,
              async () => assembled.schedules
            ),
            usageStore: usageAt(directory, workspaceId),
          }
        : { triggers: new MemoryTriggerStore(assembled.schedules) }),
      ...overrides,
    };
  }
  if (injected !== undefined && dataDir === undefined) {
    return { sessions: new MemorySessionStore(), ...overrides };
  }
  if (dataDir === undefined) {
    return { sessions: new MemorySessionStore() };
  }
  const own = defaultWorkspaceDatabase(dataDir, root, workspaceId);
  return {
    authorizationStore: own.authorizationStore,
    automationStore: own.automations,
    own,
    records: own.records,
    runs: own.runs,
    sessions: own.sessions,
    triggers: own.triggers,
    usageStore: own.usage,
    ...overrides,
  };
}

function engineOver(
  options: EngineOptions,
  own: WorkspaceDatabase | undefined,
  useDirectEngine: boolean
): Engine {
  if (own !== undefined) {
    return new OwnDatabaseEngine(options, own);
  }
  return useDirectEngine ? new Engine(options) : new PublishedEngine(options);
}

class OwnDatabaseEngine extends PublishedEngine {
  readonly #database: WorkspaceDatabase;

  constructor(options: EngineOptions, database: WorkspaceDatabase) {
    super(options);
    this.#database = database;
  }

  override dispose(): Promise<void> {
    return inTurn(
      () => super.dispose(),
      () => this.#database.close(),
      "Failed to dispose the engine and close its database"
    );
  }
}

function containersFor(
  {
    catalog,
    liveness,
    print,
    root,
    sandboxDriver,
    workspaceId,
  }: CreateEngineOptions,
  worktreeHome: string,
  provisionCowMountHome: () => string | undefined,
  trustedWorktreeRoots: () => readonly string[],
  store: ContainerStore | undefined,
  foundryRoot: string
): () => Promise<Containers> {
  const resolveDriver = async (): Promise<Driver> => {
    if (sandboxDriver !== undefined) {
      return typeof sandboxDriver === "function"
        ? await sandboxDriver()
        : sandboxDriver;
    }
    mkdirSync(worktreeHome, { mode: 0o700, recursive: true });
    const cowMountHome = provisionCowMountHome();
    const declared = [...catalog.workspaces].map((path) => resolve(root, path));
    const { createMicrosandboxDriver } = await import(
      "@foundry/sandbox/providers/microsandbox"
    );
    return createMicrosandboxDriver({
      allowedMountRoots: () =>
        allowedMountRoots([
          root,
          worktreeHome,
          ...(cowMountHome === undefined ? [] : [cowMountHome]),
          ...declared,
          ...trustedWorktreeRoots(),
        ]),
      allowedMountRootsById: {
        [CLAUDE_SANDBOX_AUTH_MOUNT_ID]: () =>
          allowedMountRoots([claudeAuthRoot(foundryRoot)]),
      },
    });
  };
  return async () =>
    createContainers({
      driver: await resolveDriver(),
      holder: containerHolder(liveness ?? NODE_OWNER_LIVENESS),
      instanceLabel: `marbles-${workspaceId}`,
      report: (line) => print(`[sandbox] ${line}`),
      store: store ?? new MemoryContainerStore(),
    });
}

function realPath(file: string | undefined): string | undefined {
  if (file === undefined) {
    return;
  }
  try {
    let current = resolve(file);
    for (let hops = 0; hops < 40; hops += 1) {
      const parent = realpathSync(dirname(current));
      current = join(parent, basename(current));
      if (!lstatSync(current).isSymbolicLink()) {
        return current;
      }
      current = resolve(parent, readlinkSync(current));
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function hostRuntimeOptions(
  options: CreateEngineOptions
): Pick<
  EngineOptions,
  | "createQueueClient"
  | "ignoreWorkflowRetry"
  | "leaseTtlMs"
  | "liveness"
  | "outputSink"
  | "recoveryIntervalMs"
> {
  return {
    ...(options.createQueueClient === undefined
      ? {}
      : { createQueueClient: options.createQueueClient }),
    ...(options.ignoreWorkflowRetry === undefined
      ? {}
      : { ignoreWorkflowRetry: options.ignoreWorkflowRetry }),
    ...(options.leaseTtlMs === undefined
      ? {}
      : { leaseTtlMs: options.leaseTtlMs }),
    liveness: options.liveness ?? NODE_OWNER_LIVENESS,
    ...(options.outputSink === undefined
      ? {}
      : { outputSink: options.outputSink }),
    ...(options.recoveryIntervalMs === undefined
      ? {}
      : { recoveryIntervalMs: options.recoveryIntervalMs }),
  };
}

function resolveEngineRoots(
  options: CreateEngineOptions,
  dataDir: string | undefined
): { readonly foundryRoot: string; readonly marblesDir?: string } {
  const marblesDir =
    options.marblesDir ??
    (dataDir === undefined
      ? undefined
      : resolveMarblesDir(
          dataDir,
          options.root,
          options.workspaceId,
          options.environment
        ));
  const foundryRoot = foundryRootFrom({
    ...(options.environment === undefined ? {} : { env: options.environment }),
    ...(marblesDir === undefined ? {} : { marblesDir }),
  });
  return {
    foundryRoot,
    ...(marblesDir === undefined ? {} : { marblesDir }),
  };
}

export function createEngine(options: CreateEngineOptions): Engine {
  const { catalog, print, root, workspaceId } = options;
  const home = options.home ?? homedir();
  const { dataDir, spawned } = Engine.persistence({
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    ...(options.spawned === undefined ? {} : { spawned: options.spawned }),
  });
  const worktrees = PublishedEngine.worktreesFor(dataDir);
  const extraWorktreeRoots = new Set<string>();
  const declaredWorkspaces = [...catalog.workspaces].map((path) =>
    resolve(root, path)
  );
  const baseExcludedCowRoots = [root, ...declaredWorkspaces];
  let cowMountProvisioned = false;
  let provisionedCowMountHome: string | undefined;
  const provisionCowMountHome = (): string | undefined => {
    if (!cowMountProvisioned) {
      cowMountProvisioned = true;
      provisionedCowMountHome = tryPrepareCowMountRoot(
        dataDir,
        baseExcludedCowRoots
      );
    }
    return provisionedCowMountHome;
  };
  const { database, stores: injected } = options;
  const assembled = databaseStoresFor(options, database);
  const { own, ...kept } = recordsFor(dataDir, injected, options, assembled);
  const dbStores =
    assembled === undefined
      ? undefined
      : {
          artifacts: assembled.artifactStore,
          containers: assembled.containers,
          workspaces: assembled.workspaces,
        };
  const containerStore = injected?.containers ?? dbStores?.containers;
  const workspaceStore = injected?.workspaces ?? dbStores?.workspaces;
  const artifacts = artifactsFor(dbStores, injected?.artifacts, options);
  const { foundryRoot, marblesDir } = resolveEngineRoots(options, dataDir);
  const outputSink =
    options.outputSink ??
    (marblesDir === undefined ? undefined : new FileRunOutputSink(marblesDir));
  const parentScope = parentScopeFor(options);
  const engineOptions: EngineOptions = {
    pools: {
      [DEFAULT_POOL]: DEFAULT_HOSTED_POOL_LIMIT,
      ...catalog.poolRecords(),
      ...options.pools,
    },
    ...artifacts,
    askable: options.askable,
    catalog,
    commandRunner,
    ...(containerStore === undefined ? {} : { containerRows: containerStore }),
    containers: containersFor(
      options,
      worktrees,
      provisionCowMountHome,
      () => [...extraWorktreeRoots],
      containerStore,
      foundryRoot
    ),
    createMcpClient: createNodeMcpClient,
    ensureWorktreeDir,
    gitAt: nodeGitAt(),
    home,
    ...hostRuntimeOptions(options),
    onTrustWorktreeRoot: (dir) => {
      if (isTrustedWorktreeMount(dir, root)) {
        extraWorktreeRoots.add(dir);
      }
    },
    ...(outputSink === undefined ? {} : { outputSink }),
    ...(parentScope === undefined ? {} : { parentScope }),
    ...(options.log ? { log: options.log } : {}),
    ...modelsFor(options),
    print,
    promptSources: workspacePromptSources({ home }),
    readFeedMedia,
    resolveFeedMedia,
    ...kept,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(dataDir === undefined ? {} : { dataDir }),
    defaults: {
      ...catalog.executionDefaults(),
      ...options.defaults,
    },
    environment: options.environment ?? environmentSnapshot(),
    root,
    sandboxAuthMounts: (spec) =>
      claudeSandboxAuthMounts(foundryRoot, spec.auth),
    sandboxSetup: {
      descriptors: SANDBOX_HARNESSES,
      drivers: FIRST_PARTY_DRIVERS,
      prepareSandbox,
      resolveSandboxAuthDir: (input) =>
        resolveClaudeSandboxAuthDir({ ...input, foundryRoot }),
    },
    skills: skillResolver({ home, workspace: root }),
    ...(spawned === undefined ? {} : { spawned }),
    stageCopyOnWrite: async (source, stageOptions) => {
      const trustedRoots = allowedMountRoots([
        root,
        worktrees,
        ...declaredWorkspaces,
        ...extraWorktreeRoots,
      ]);
      await resolveHostMountSpecs(
        [
          {
            access: "read-only",
            id: "workspace",
            source: { kind: "host-directory", path: source },
            target: DEFAULT_SANDBOX_WORKING_DIRECTORY,
          },
        ],
        trustedRoots
      );
      const cached = provisionCowMountHome();
      let stagingRoot: string;
      if (cached !== undefined && isCandidateOutsideRoots(cached, [source])) {
        stagingRoot = cached;
      } else if (options.sandboxDriver === undefined) {
        throw new SandboxError(
          "invalid_contract",
          "no writable copy-on-write staging root is registered with the sandbox driver"
        );
      } else {
        stagingRoot = prepareCowMountRoot(dataDir, [
          ...baseExcludedCowRoots,
          source,
        ]);
      }
      return await stageCopyOnWrite(source, { ...stageOptions, stagingRoot });
    },
    stopOrphans,
    workspaceId,
    ...(options.workspaceMaterialization === undefined
      ? {}
      : { workspaceMaterialization: options.workspaceMaterialization }),
    workspaces: localWorkspaces({}, workspaceStore),
    worktrees,
  };
  const engine = engineOver(
    engineOptions,
    own,
    injected !== undefined && database === undefined && dataDir === undefined
  );
  declareCatalog(engine, catalog);
  unrecordedObservers(
    catalog,
    recordedSources(database, dataDir, injected),
    print
  );
  return engine;
}

function recordedSources(
  database: StoreDatabase | undefined,
  dataDir: string | undefined,
  injected: WorkspaceStoreBundle | undefined
): ReadonlySet<string> | "all" {
  if (database !== undefined || injected !== undefined) {
    return "all";
  }
  return new Set(
    dataDir === undefined
      ? ["tasks", "worktrees"]
      : ["runs", "sessions", "tasks", "worktrees"]
  );
}

function unrecordedObservers(
  catalog: Catalog,
  recorded: ReadonlySet<string> | "all",
  print: (line: string) => void
): void {
  if (recorded === "all") {
    return;
  }
  for (const observer of catalog.observers) {
    const key = sourceKey(observer.source);
    if (key !== undefined && !recorded.has(key)) {
      print(
        `[observe] ${observer.name} (${key}) receives nothing here: this engine keeps its ${key} without recording their changes`
      );
    }
  }
}

function createDefaultEngine(): Engine {
  const machine = layout();
  const { id, root } = machine.workspace(process.cwd());
  return createEngine({
    artifacts: machine.artifacts,
    catalog: new Catalog(),
    marblesDir: machine.marblesDir,
    plugins: [...DEFAULT_PROVIDERS],
    print: (line) => {
      process.stderr.write(`${line}\n`);
    },
    root,
    workspaceId: id,
    workspacesDir: machine.workspacesDir,
  });
}

function installDefaultRuntime(): void {
  setDefaultRoot(() => process.cwd());
  if (hasDefaultRuntime()) {
    return;
  }
  setDefaultRuntime(async () => {
    const engine = createDefaultEngine();
    const problems =
      (await engine.providers
        ?.refresh()
        .catch((error: unknown) => [String(error)])) ?? [];
    for (const problem of problems) {
      process.stderr.write(`[providers] ${problem}\n`);
    }
    process.once("beforeExit", () => {
      dispose().catch(() => undefined);
    });
    return engine;
  });
}

installDefaultRuntime();

function parentScopeFor(
  options: CreateEngineOptions
): EngineOptions["parentScope"] {
  const directory = options.state ?? options.marblesDir;
  if (options.parentScope !== undefined || !directory) {
    return options.parentScope;
  }
  return localParentScope(
    directory,
    options.root,
    options.workspaceId,
    options.workspacesDir ?? defaultWorkspacesDir(directory)
  );
}

function databaseStoresFor(
  options: CreateEngineOptions,
  database: StoreDatabase | undefined
) {
  return database === undefined
    ? undefined
    : assembleSqliteWorkspaceStores(database, options.workspaceId, {
        ...(options.artifacts === undefined
          ? {}
          : {
              blobs: blobFiles(artifactBlobsPath(options.artifacts)),
            }),
        location: realPath(options.databaseFile),
      });
}
