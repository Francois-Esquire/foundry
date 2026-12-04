import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type {
  ModuleCapabilityProvider,
  ModuleGatewayInvocationRecord,
  ModuleLiveApprovalsOptions,
} from "@foundry/modules/gateway";
import { createModuleSelectedCheckouts } from "@foundry/modules/node";
import { createModulePlatform } from "@foundry/modules/platform";
import { createContainers, type Driver } from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import type { WorksExecution } from "~/main/execution/contract";
import type { ModulePersistence } from "../artifact-store";
import { moduleFolder } from "../local-library";
import type { SandboxCapacity } from "../sandboxes/capacity";
import type { ModuleSettings } from "../settings";
import { type ModuleRuntime, ModuleRuntimeError } from "./controller";
import { createInstalledPrograms } from "./installed";
import {
  createModulePrivateFiles,
  restrictProgramMounts,
} from "./private-files";
import { checkSqlite, snapshotSqlite } from "./sqlite";
import { connectModuleSocket } from "./websocket";

export interface ModuleRuntimeOptions {
  readonly capacity: SandboxCapacity;
  readonly driver?: () => Promise<Driver>;
  readonly execution: Pick<WorksExecution, "dispatch">;
  readonly liveApprovals?: boolean | ModuleLiveApprovalsOptions;
  readonly observeInvocation?: (record: ModuleGatewayInvocationRecord) => void;
  readonly persistence: ModulePersistence;
  readonly providers: readonly ModuleCapabilityProvider[];
  readonly root: string;
  readonly settings?: Pick<ModuleSettings, "user">;
  readonly stopped?: (installationId: string) => Promise<void>;
}

export async function createModuleRuntime(
  options: ModuleRuntimeOptions
): Promise<ModuleRuntime> {
  const { root } = options;
  const { artifacts, authorization, modules: store } = options.persistence;
  const legacyRuntime = path.join(root, ".runtime");
  const driver = options.driver
    ? await options.driver()
    : await (async () => {
        const { createMicrosandboxDriver } = await import(
          "@foundry/sandbox/providers/microsandbox"
        );
        return createMicrosandboxDriver({ allowedMountRoots: [root] });
      })();
  const files = createModulePrivateFiles({
    checkDatabase: checkSqlite,
    root,
    snapshotDatabase: snapshotSqlite,
  });
  const containers = restrictProgramMounts(
    createContainers({
      driver,
      instanceLabel: createHash("sha256")
        .update(legacyRuntime)
        .digest("hex")
        .slice(0, 16),
      mountTargetRoot: "/foundry",
      store: new MemoryContainerStore(),
    }),
    files
  );
  const releases = createModuleSelectedCheckouts({
    artifacts,
    checkoutPath: (moduleId) => moduleFolder(root, moduleId).artifact,
  });
  const system = createModulePlatform({
    artifacts,
    authorization,
    checkouts: releases,
    containers,
    files,
    ...(options.liveApprovals === undefined
      ? {}
      : { liveApprovals: options.liveApprovals }),
    ...(options.observeInvocation === undefined
      ? {}
      : { observeInvocation: options.observeInvocation }),
    providers: options.providers,
    store,
    transport: { connect: connectModuleSocket },
  });
  return createInstalledPrograms({
    capacity: options.capacity,
    execution: options.execution,
    files,
    async prepare() {
      await mkdir(root, { mode: 0o700, recursive: true });
      if (driver.isInstalled !== undefined && !(await driver.isInstalled())) {
        throw new ModuleRuntimeError(
          "Modules require the Microsandbox runtime. Install it before opening an app."
        );
      }
      await containers.sweep();
    },
    providers: options.providers,
    releases,
    settings: options.settings ?? { user: () => Promise.resolve({}) },
    async shutdown() {
      await containers.shutdown();
      await rm(legacyRuntime, { force: true, recursive: true });
    },
    ...(options.stopped === undefined ? {} : { stopped: options.stopped }),
    store,
    system,
  });
}
