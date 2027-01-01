import path from "node:path";
import type { ArtifactSubstrate } from "@foundry/artifacts";
import type { Authorization } from "@foundry/authorization";
import type { InstallationId } from "@foundry/modules";
import type { ModuleLiveApprovalsOptions } from "@foundry/modules/gateway";
import type { Driver } from "@foundry/sandbox";
import { Models } from "@foundry.sh/marbles/lib";
import { ModuleAgents } from "./ai/agents";
import { ModuleTokenBudget } from "./ai/budget";
import { ModuleAi } from "./ai/service";
import type { RouterContext } from "./api/context";
import { EditorBindings } from "./artifacts/bindings";
import { openSqliteEditorPreferenceStore } from "./artifacts/editor-preferences";
import { discoverEditors } from "./artifacts/editors";
import { recoverArtifactEvidence } from "./artifacts/gateway/mutations";
import { openSqliteArtifactReceiptStore } from "./artifacts/gateway/receipts";
import { EditorResolver } from "./artifacts/resolver";
import { WorksArtifacts } from "./artifacts/service";
import { openWorksArtifacts } from "./artifacts/store";
import {
  openWorksAuthorization,
  type WorksAuthorization,
} from "./authorization";
import type { DesktopBridge } from "./desktop/bridge";
import { type McpServerAdapter, ModuleMcpHub } from "./ecosystem/mcp-hub";
import { WorksMcpServer } from "./ecosystem/mcp-server";
import { ModuleBus } from "./ecosystem/module-bus";
import { SecretProxy } from "./ecosystem/secret-proxy";
import { ExecutionAudit } from "./execution/audit";
import type { WorksExecution } from "./execution/contract";
import { startWorksEngine, type WorksEngineOptions } from "./execution/engine";
import { routeModuleLibrary } from "./execution/library";
import { ModuleWorkflows } from "./execution/module-workflows";
import { ExecutionRetention } from "./execution/retention";
import { SourceEvidence } from "./execution/source-evidence";
import { WORKS_WORKFLOWS } from "./execution/workflows";
import { ModuleApprovals } from "./gateway/approvals";
import {
  createModuleDelegation,
  type ModuleDelegation,
} from "./gateway/delegation";
import type { WorksCapability } from "./gateway/provider-kit";
import { ModuleAccess, networkAccess } from "./modules/access";
import type { ModulePersistence } from "./modules/artifact-store";
import {
  type AuthoringModels,
  ModuleAuthoring,
} from "./modules/authoring/service";
import { type BuildRuntime, ModuleBuilds } from "./modules/builds/controller";
import { createBuildRuntime } from "./modules/builds/runtime";
import {
  capabilityProviders,
  worksCapabilities,
  worksCapabilityCatalog,
} from "./modules/capabilities";
import {
  createModuleRecords,
  type ModuleLibrary,
  readModuleManifest,
} from "./modules/library";
import {
  openLocalModuleLibrary,
  openLocalModulePersistence,
} from "./modules/local-library";
import { ModulePower } from "./modules/power";
import {
  type ModuleRuntime,
  ModuleSessions,
} from "./modules/runtime/controller";
import { moduleInstallationId } from "./modules/runtime/installation";
import { ProgramCalls } from "./modules/runtime/program-calls";
import {
  createModuleRuntime,
  type ModuleRuntimeOptions,
} from "./modules/runtime/runtime";
import { SandboxCapacity } from "./modules/sandboxes/capacity";
import { ModuleSandboxes } from "./modules/sandboxes/coordinator";
import { ModuleSettings } from "./modules/settings";
import type { ThemeFeed } from "./modules/theme-capability";
import { type QuitCleanup, shutdownInStages } from "./quit";
import type { Vault } from "./vault/vault";

export interface WorksOptions {
  readonly allowedFileRoots?: readonly string[];
  readonly artifacts?: ArtifactSubstrate;
  readonly authority?: WorksAuthorization;
  readonly builds?: (sandboxes: ModuleSandboxes) => BuildRuntime;
  readonly desktop?: DesktopBridge;
  readonly driver?: () => Promise<Driver>;
  readonly liveApprovals?: boolean | ModuleLiveApprovalsOptions;
  readonly mcpServers?: readonly McpServerAdapter[];
  readonly models?: Models;
  readonly moduleRoot: string;
  readonly print?: (line: string) => void;
  readonly programs?: (options: ModuleRuntimeOptions) => Promise<ModuleRuntime>;
  readonly routes?: AuthoringModels;
  readonly runs?: WorksEngineOptions["runs"];
  readonly theme?: ThemeFeed;
  readonly userData: string;
  readonly vault?: Pick<Vault, "resolve">;
}

interface WorksServices {
  readonly access: ModuleAccess;
  readonly approvals: ModuleApprovals;
  readonly artifacts: WorksArtifacts;
  readonly audit: ExecutionAudit;
  readonly authoring: ModuleAuthoring;
  readonly builds: ModuleBuilds;
  readonly editors: EditorResolver;
  readonly moduleSettings: ModuleSettings;
  readonly modules: ModuleLibrary;
  readonly power: ModulePower;
  readonly sessions: ModuleSessions;
}

export interface Works {
  readonly authorization: Authorization;
  close(): Promise<void>;
  readonly delegation: ModuleDelegation;
  readonly mcp: ModuleMcpHub;
  readonly mcpServer: WorksMcpServer;
  readonly moduleBus: ModuleBus;
  readonly rpc: WorksServices;
  readonly stages: readonly (readonly QuitCleanup[])[];
  readonly testing: {
    readonly calls: ProgramCalls;
    readonly execution: WorksExecution;
    readonly persistence: ModulePersistence;
    readonly runtime: ModuleRuntime;
    readonly workflows: ModuleWorkflows;
  };
}

class TeardownStages {
  readonly #stages: [
    QuitCleanup[],
    QuitCleanup[],
    QuitCleanup[],
    QuitCleanup[],
  ] = [[], [], [], []];

  add(stage: 0 | 1 | 2 | 3, part: QuitCleanup): void {
    this.#stages[stage].push(part);
  }

  ordered(): readonly (readonly QuitCleanup[])[] {
    return this.#stages
      .filter((stage) => stage.length > 0)
      .map((stage) => [...stage]);
  }
}

export async function composeWorks(options: WorksOptions): Promise<Works> {
  const { userData } = options;
  const print = options.print ?? (() => undefined);
  const models = options.models ?? new Models();
  const teardown = new TeardownStages();

  const authority =
    options.authority ??
    (await openWorksAuthorization(path.join(userData, "authorization.sqlite")));
  if (options.authority === undefined) {
    teardown.add(3, {
      shutdown: () => {
        authority.close();
        return Promise.resolve();
      },
    });
  }

  try {
    const execution = await startWorksEngine({
      authorization: authority.authorization,
      directory: path.join(userData, "engine"),
      models,
      print,
      ...(options.runs === undefined ? {} : { runs: options.runs }),
      workflows: WORKS_WORKFLOWS,
    });
    teardown.add(2, { shutdown: () => execution.close() });
    return await composeOver(
      execution,
      { ...options, authority, models, print },
      teardown
    );
  } catch (error) {
    for (const failure of await shutdownInStages(teardown.ordered())) {
      print(`Works startup cleanup failed: ${String(failure)}`);
    }
    throw error;
  }
}

interface ResolvedComposeOptions extends WorksOptions {
  readonly authority: WorksAuthorization;
  readonly models: Models;
  readonly print: (line: string) => void;
}

async function composeOver(
  execution: WorksExecution,
  options: ResolvedComposeOptions,
  teardown: TeardownStages
): Promise<Works> {
  const { authority, moduleRoot, print, userData } = options;
  const routes: AuthoringModels = options.routes ?? {
    route() {
      throw new Error(
        "Add a Gateway or Vercel API key in Settings to use the chat."
      );
    },
  };
  const persistence = await openLocalModulePersistence(moduleRoot, {
    authority,
    legacyUserData: userData,
  });
  teardown.add(3, {
    shutdown: () => {
      persistence.close();
      return Promise.resolve();
    },
  });

  const moduleSettings = new ModuleSettings({
    directory: path.join(userData, "module-settings"),
    execution,
    library: {
      manifest: (id) => readModuleManifest(persistence, id),
    },
  });
  const sourceEvidence = new SourceEvidence({
    execution,
    onCommitted: async (moduleId) => {
      try {
        await moduleSettings.applyQueues(moduleId);
      } catch (error) {
        print(`Module queue settings not applied: ${String(error)}`);
      }
    },
    registeredArtifact: persistence.registeredArtifact,
    registeredArtifacts: persistence.registeredArtifacts,
  });

  const artifactSubstrate =
    options.artifacts ??
    (await openWorksArtifacts({
      ...(options.allowedFileRoots === undefined
        ? {}
        : { allowedFileRoots: options.allowedFileRoots }),
      blobDirectory: path.join(userData, "artifacts", "blobs"),
      database: authority.database,
    }));
  const artifactReceipts = await openSqliteArtifactReceiptStore({
    database: authority.database,
  });
  const editorBindings = new EditorBindings();
  teardown.add(0, {
    shutdown: () => {
      editorBindings.close();
      return Promise.resolve();
    },
  });
  const editorPreferences = await openSqliteEditorPreferenceStore({
    database: authority.database,
  });
  const artifacts = new WorksArtifacts(artifactSubstrate);

  const workflows = new ModuleWorkflows({ execution, models: routes });
  teardown.add(0, workflows);
  const artifactHost = {
    ...(options.allowedFileRoots === undefined
      ? {}
      : { allowedFileRoots: options.allowedFileRoots }),
    artifacts: artifactSubstrate,
    bindings: editorBindings,
    execution,
    limits: (moduleId: string) => moduleSettings.artifactLimits(moduleId),
    moduleArtifacts: persistence.artifacts,
    modules: persistence.modules,
    onError: (message: string, cause?: unknown) => {
      print(cause === undefined ? message : `${message}: ${String(cause)}`);
    },
    receipts: artifactReceipts,
  };
  const tokenBudget = new ModuleTokenBudget();
  const ai = new ModuleAi({ budget: tokenBudget, execution, models: routes });
  teardown.add(0, ai);
  const agents = new ModuleAgents({
    authorization: authority.authorization,
    budget: tokenBudget,
    execution,
    models: routes,
  });
  teardown.add(0, agents);
  const mcp = new ModuleMcpHub({
    execution,
    ...(options.mcpServers === undefined
      ? {}
      : { servers: options.mcpServers }),
  });
  teardown.add(0, mcp);
  const moduleBus = new ModuleBus({ execution });
  const secrets =
    options.vault === undefined
      ? undefined
      : new SecretProxy({ execution, vault: options.vault });
  const gateway = worksCapabilities({
    agents: { agents, modules: persistence.modules },
    ai,
    artifacts: artifactHost,
    ...(options.desktop === undefined ? {} : { desktop: options.desktop }),
    execution: { modules: persistence.modules, workflows },
    mcp,
    moduleBus,
    ...(secrets === undefined ? {} : { secrets }),
    ...(options.theme === undefined ? {} : { theme: options.theme }),
  });
  const providers = capabilityProviders(gateway);
  const catalog = worksCapabilityCatalog(providers);

  const records = createModuleRecords(persistence, {
    catalog,
    sourceLimits: async (id) =>
      (await moduleSettings.authoringLimits(id)).source,
  });
  const localModules = await openLocalModuleLibrary(moduleRoot, {
    records,
    saves: sourceEvidence,
  });
  const modules = routeModuleLibrary(localModules, execution, {
    added: (moduleId) => moduleSettings.applyQueues(moduleId),
  });

  for (const { error, moduleId } of await sourceEvidence.recoverAll()) {
    print(`Module ${moduleId} save recovery failed: ${String(error)}`);
  }
  for (const {
    error,
    installationId,
    operation,
    request,
  } of await recoverArtifactEvidence(artifactHost)) {
    print(
      `Artifact ${operation} evidence recovery failed (${installationId}/${request}): ${String(error)}`
    );
  }

  const capacity = new SandboxCapacity();
  const power = new ModulePower({
    execution,
    file: path.join(userData, "module-power.json"),
  });
  const admit = (moduleId: string) => power.admit(moduleId);
  const sandboxes = new ModuleSandboxes({
    admit,
    capacity,
    driver:
      options.driver ??
      (async () => {
        const { createMicrosandboxDriver } = await import(
          "@foundry/sandbox/providers/microsandbox"
        );
        return createMicrosandboxDriver();
      }),
    instance: moduleRoot,
    resources: (moduleId) => moduleSettings.sandboxResources(moduleId),
  });
  teardown.add(1, sandboxes);

  const builds = new ModuleBuilds({
    execution,
    library: modules,
    runtime:
      options.builds?.(sandboxes) ?? createBuildRuntime(sandboxes, catalog),
  });
  teardown.add(0, builds);

  const approvals = new ModuleApprovals({
    execution,
    library: modules,
    store: persistence.modules,
  });
  const delegation = createModuleDelegation(authority.authorization);

  const liveApprovals = options.liveApprovals ?? true;
  const calls = new ProgramCalls();
  const runtime = await (options.programs ?? createModuleRuntime)({
    capacity,
    ...(options.driver === undefined ? {} : { driver: options.driver }),
    execution,
    liveApprovals,
    observeInvocation: calls.record,
    persistence,
    providers,
    root: moduleRoot,
    settings: moduleSettings,
    stopped: async (installationId) => {
      const results = await Promise.allSettled([
        Promise.resolve().then(() =>
          editorBindings.stopped(moduleInstallationId(installationId))
        ),
        ai.stoppedInstallation(installationId),
        workflows.stoppedInstallation(installationId),
        agents.stoppedInstallation(installationId),
        approvals.stoppedInstallation(installationId as InstallationId),
      ]);
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : []
      );
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          `Module ${installationId} stop cleanup failed`
        );
      }
    },
  });
  const sessions = new ModuleSessions({
    admit,
    calls,
    execution,
    library: modules,
    runtime,
  });
  teardown.add(0, sessions);
  power.govern(sessions);
  power.govern({
    live: (moduleId) => sandboxes.live().includes(moduleId),
    stop: (moduleId) => sandboxes.stop(moduleId),
  });
  power.govern({
    stop: (moduleId) => {
      editorBindings.invalidate(moduleInstallationId(moduleId));
      return Promise.resolve();
    },
  });

  const editors = new EditorResolver({
    artifacts: artifactSubstrate,
    bindings: editorBindings,
    discover: discoverEditors({
      library: modules,
      liveApprovals: liveApprovals !== false,
      onError: (moduleId, error) => {
        print(`Module ${moduleId} editor discovery failed: ${String(error)}`);
      },
      power,
      store: persistence.modules,
    }),
    preferences: editorPreferences,
  });

  const capabilities: readonly WorksCapability[] = [
    ...gateway,
    networkAccess((moduleId) => sessions.restart(moduleId)),
  ];
  const access = new ModuleAccess({
    capabilities,
    execution,
    library: modules,
    runtime,
    store: persistence.modules,
  });
  const authoring = new ModuleAuthoring({
    directory: path.join(userData, "authoring"),
    execution,
    library: modules,
    limits: (moduleId) => moduleSettings.authoringLimits(moduleId),
    models: routes,
    sandboxes,
  });
  teardown.add(0, authoring);

  const retention = new ExecutionRetention({
    policy: (moduleId) => moduleSettings.auditRetention(moduleId),
    runs: execution.runs,
  });
  teardown.add(0, retention);

  for (const module of await modules.list()) {
    try {
      await moduleSettings.applyQueues(module.id);
    } catch (error) {
      print(`Module ${module.id} queue settings not applied: ${String(error)}`);
    }
  }
  try {
    await retention.start();
  } catch (error) {
    print(`Run retention failed: ${String(error)}`);
  }

  const mcpServer = new WorksMcpServer({
    access,
    authorization: authority.authorization,
    bus: moduleBus,
    modules,
  });
  const stages = teardown.ordered();
  const rpc = {
    access,
    approvals,
    artifacts,
    audit: new ExecutionAudit({
      moduleIds: async () => (await modules.list()).map((item) => item.id),
      retention,
      runs: execution.runs,
    }),
    authoring,
    builds,
    editors,
    moduleSettings,
    modules,
    power,
    sessions,
  } satisfies Omit<RouterContext, "vault">;
  return {
    authorization: authority.authorization,
    async close(): Promise<void> {
      const failures = await shutdownInStages(stages);
      if (failures.length) {
        throw new AggregateError(failures, "Works cleanup failed");
      }
    },
    delegation,
    mcp,
    mcpServer,
    moduleBus,
    rpc,
    stages,
    testing: {
      calls,
      execution,
      persistence,
      runtime,
      workflows,
    },
  };
}
