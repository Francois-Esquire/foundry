import path from "node:path";
import type { Authorization } from "@foundry/authorization";
import type { AuthorizationStore } from "@foundry/authorization/store";
import type { Driver } from "@foundry/sandbox";
import { Models } from "@foundry.sh/marbles/engine";
import type { RouterContext } from "./api/context";
import {
  openWorksAuthorization,
  type WorksAuthorization,
} from "./authorization";
import { ExecutionAudit } from "./execution/audit";
import type { WorksExecution } from "./execution/contract";
import { startWorksEngine, type WorksEngineOptions } from "./execution/engine";
import { routeModuleLibrary } from "./execution/library";
import { ModuleWorkflows } from "./execution/module-workflows";
import { ExecutionRetention } from "./execution/retention";
import {
  type SourceCommitter,
  SourceEvidence,
  type SourceSave,
  type SourceSaves,
} from "./execution/source-evidence";
import { WORKS_WORKFLOWS } from "./execution/workflows";
import type { WorksCapability } from "./gateway/provider-kit";
import { ModuleAccess, networkAccess } from "./modules/access";
import {
  type ModulePersistence,
  modulePersistence,
} from "./modules/artifact-store";
import { vaultAuthoringModels } from "./modules/authoring/models";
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
import { createModuleRecords, type ModuleLibrary } from "./modules/library";
import {
  openLocalModuleLibrary,
  openModuleStore,
} from "./modules/local-library";
import { ModulePower } from "./modules/power";
import {
  type ModuleRuntime,
  ModuleSessions,
} from "./modules/runtime/controller";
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
  readonly authorization?: Authorization;
  readonly authorizationStore?: AuthorizationStore;
  readonly builds?: (sandboxes: ModuleSandboxes) => BuildRuntime;
  readonly driver?: () => Promise<Driver>;
  readonly executionStore?: WorksEngineOptions["executionStore"];
  readonly models?: Models;
  readonly moduleRoot: string;
  readonly print?: (line: string) => void;
  readonly programs?: (options: ModuleRuntimeOptions) => Promise<ModuleRuntime>;
  readonly routes?: AuthoringModels;
  readonly theme?: ThemeFeed;
  readonly userData: string;
  readonly vault?: Pick<Vault, "resolve">;
}

interface WorksServices {
  readonly access: ModuleAccess;
  readonly audit: ExecutionAudit;
  readonly authoring: ModuleAuthoring;
  readonly builds: ModuleBuilds;
  readonly moduleSettings: ModuleSettings;
  readonly modules: ModuleLibrary;
  readonly power: ModulePower;
  readonly sessions: ModuleSessions;
}

export interface Works {
  readonly authorization: Authorization;
  close(): Promise<void>;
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

export async function composeWorks(options: WorksOptions): Promise<Works> {
  const { userData } = options;
  const print = options.print ?? (() => undefined);
  const models = options.models ?? new Models();
  const opened: QuitCleanup[] = [];

  let ownedAuth: WorksAuthorization | undefined;
  let { authorization, authorizationStore } = options;
  if (authorization === undefined) {
    ownedAuth = await openWorksAuthorization(
      path.join(userData, "authorization.sqlite")
    );
    ({ authorization, store: authorizationStore } = ownedAuth);
    opened.unshift({
      shutdown: () => {
        ownedAuth?.close();
        return Promise.resolve();
      },
    });
  }

  try {
    const execution = await startWorksEngine({
      authorization,
      ...(authorizationStore === undefined ? {} : { authorizationStore }),
      directory: path.join(userData, "engine"),
      ...(options.executionStore === undefined
        ? {}
        : { executionStore: options.executionStore }),
      models,
      print,
      workflows: WORKS_WORKFLOWS,
    });
    opened.unshift({ shutdown: () => execution.close() });
    return await composeOver(
      execution,
      {
        ...options,
        authorization,
        authorizationStore,
        models,
        ownedAuth,
        print,
      },
      (part) => {
        opened.unshift(part);
      }
    );
  } catch (error) {
    for (const failure of await shutdownInStages(
      opened.map((part) => [part])
    )) {
      print(`Works startup cleanup failed: ${String(failure)}`);
    }
    throw error;
  }
}

interface ResolvedComposeOptions extends WorksOptions {
  readonly authorization: Authorization;
  readonly authorizationStore: AuthorizationStore | undefined;
  readonly models: Models;
  readonly ownedAuth: WorksAuthorization | undefined;
  readonly print: (line: string) => void;
}

async function composeOver(
  execution: WorksExecution,
  options: ResolvedComposeOptions,
  opened: (part: QuitCleanup) => void
): Promise<Works> {
  const {
    authorization,
    authorizationStore,
    models,
    moduleRoot,
    ownedAuth,
    print,
    userData,
  } = options;
  const routes: AuthoringModels =
    options.routes ??
    (options.vault
      ? vaultAuthoringModels(models, options.vault)
      : {
          route() {
            throw new Error(
              "Add a Gateway or Vercel API key in Settings to use the chat."
            );
          },
        });
  const store = await openModuleStore(moduleRoot, {
    authorization,
    ...(authorizationStore === undefined ? {} : { authorizationStore }),
    legacyUserData: userData,
  });
  const persistence = modulePersistence(store);
  const sourceEvidence = new SourceEvidence({
    execution,
    moduleArtifacts: persistence.moduleArtifacts,
  });
  let applyQueues: (moduleId: string) => Promise<void> = () =>
    Promise.resolve();
  const saves = followSaves(sourceEvidence, async (moduleId) => {
    await applyQueues(moduleId).catch((error: unknown) => {
      print(`Module queue settings not applied: ${String(error)}`);
    });
  });
  let moduleSettings!: ModuleSettings;
  const records = createModuleRecords(store, {
    sourceLimits: async (id) =>
      (await moduleSettings.authoringLimits(id)).source,
  });
  const localModules = await openLocalModuleLibrary(moduleRoot, {
    records,
    saves,
  });
  const modules = routeModuleLibrary(localModules, execution, {
    added: (moduleId) => applyQueues(moduleId),
  });
  moduleSettings = new ModuleSettings({
    directory: path.join(userData, "module-settings"),
    execution,
    library: modules,
  });
  applyQueues = (moduleId) => moduleSettings.applyQueues(moduleId);

  for (const { error, moduleId } of await sourceEvidence.recoverAll()) {
    print(`Module ${moduleId} save recovery failed: ${String(error)}`);
  }

  const workflows = new ModuleWorkflows({ execution, models: routes });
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
  opened(sandboxes);

  const gateway = worksCapabilities({
    execution: { modules: persistence.modules, workflows },
    ...(options.theme === undefined ? {} : { theme: options.theme }),
  });
  const providers = capabilityProviders(gateway);
  const builds = new ModuleBuilds({
    execution,
    library: modules,
    runtime:
      options.builds?.(sandboxes) ??
      createBuildRuntime(sandboxes, worksCapabilityCatalog(providers)),
  });
  const calls = new ProgramCalls();
  const runtime = await (options.programs ?? createModuleRuntime)({
    capacity,
    ...(options.driver === undefined ? {} : { driver: options.driver }),
    execution,
    observeInvocation: calls.record,
    persistence,
    providers,
    root: moduleRoot,
    settings: moduleSettings,
    stopped: async (installationId) => {
      await workflows.stoppedInstallation(installationId);
    },
  });
  const sessions = new ModuleSessions({
    admit,
    calls,
    execution,
    library: modules,
    runtime,
  });
  opened(sessions);
  power.govern(sessions);
  power.govern({
    live: (moduleId) => sandboxes.live().includes(moduleId),
    stop: (moduleId) => sandboxes.stop(moduleId),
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
  const retention = new ExecutionRetention({
    policy: (moduleId) => moduleSettings.auditRetention(moduleId),
    runs: execution.runs,
  });

  for (const module of await modules.list()) {
    await applyQueues(module.id);
  }
  opened(retention);
  try {
    await retention.start();
  } catch (error) {
    print(`Run retention failed: ${String(error)}`);
  }

  const stages: Works["stages"] = [
    [authoring, builds, sessions, workflows, retention],
    [sandboxes],
    [{ shutdown: () => execution.close() }],
    ...(ownedAuth
      ? [
          [
            {
              shutdown: () => {
                ownedAuth.close();
                return Promise.resolve();
              },
            },
          ],
        ]
      : []),
  ];
  const rpc = {
    access,
    audit: new ExecutionAudit({ retention, runs: execution.runs }),
    authoring,
    builds,
    moduleSettings,
    modules,
    power,
    sessions,
  } satisfies Omit<RouterContext, "vault">;
  return {
    authorization,
    async close(): Promise<void> {
      const failures = await shutdownInStages(stages);
      if (failures.length) {
        throw new AggregateError(failures, "Works cleanup failed");
      }
    },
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

function followSaves(
  saves: SourceSaves,
  changed: (moduleId: string) => Promise<void>
): SourceSaves {
  return {
    admit: (moduleId) => saves.admit(moduleId),
    async run<T>(save: SourceSave, commit: SourceCommitter<T>): Promise<T> {
      let committed = false;
      try {
        const value = await saves.run<T>(save, (origin, record) =>
          commit(origin, (saved) => {
            committed = true;
            record(saved);
          })
        );
        committed = true;
        return value;
      } finally {
        if (committed) {
          await changed(save.moduleId);
        }
      }
    },
  };
}
