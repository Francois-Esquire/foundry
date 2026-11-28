import type { ArtifactSubstrate } from "@foundry/artifacts";
import type { Authorization, Permit } from "@foundry/authorization";
import { sha256Hex } from "@foundry/lib/digest";
import type {
  Container,
  ContainerLifetime,
  ContainerMountInput,
  ContainerSpecInput,
  Containers,
  MountSource,
} from "@foundry/sandbox";
import { createBackgroundTasks, type WaitUntil } from "../background-tasks";
import type { InstallationId, ModuleVersion } from "../domain";
import { ModuleStoreConflictError, ModuleStoreNotFoundError } from "../errors";
import { moduleCapabilityAccessRequest, networkAccessRequest } from "../grants";
import type { ModuleCommands } from "../modules";
import { rethrowAfterCleanup } from "./container-cleanup";
import type {
  ModuleProgramResources,
  ModuleProgramRuntimeAdapter,
  ModuleProgramRuntimeAttachInput,
} from "./contracts";
import type {
  ModuleCheckouts,
  ModuleFilesPersistence,
  PreparedInstallationFiles,
  PreparedModuleCheckout,
} from "./files";
import type {
  CreateModuleProgramRuntimeOptions,
  ModuleProgramContainer,
} from "./program-runtime";
import {
  createModuleProgramRuntime,
  MODULE_FILES_ROOT,
  MODULE_PROGRAM_PORT,
  MODULE_PROGRAM_ROOT,
  ModuleProgramRuntimeError,
} from "./program-runtime";

const OUTPUTS_PREFIX = "outputs/";

export interface CreateContainerModuleProgramRuntimeOptions {
  readonly artifacts?: Pick<ArtifactSubstrate, "getContent" | "readFile">;
  readonly authorization?: Authorization;
  readonly checkouts?: ModuleCheckouts;
  readonly containers: Pick<
    Containers,
    "get" | "start" | "restart" | "open" | "remove"
  > &
    Partial<Pick<Containers, "capabilities" | "stop">>;
  readonly fetch?: CreateModuleProgramRuntimeOptions["fetch"];
  readonly healthCheckTimeoutMs?: number;
  readonly image?: string;
  readonly lifetime?: ContainerLifetime;
  readonly now?: () => Date;
  readonly readiness?: CreateModuleProgramRuntimeOptions["readiness"];
  readonly store: Pick<
    ModuleCommands,
    "authorization" | "loadGatewayContext" | "setInstallationContainerId"
  >;
  readonly transport: CreateModuleProgramRuntimeOptions["transport"];
  readonly waitUntil?: WaitUntil;
}

export function createContainerModuleProgramRuntime(
  options: CreateContainerModuleProgramRuntimeOptions
): ModuleProgramRuntimeAdapter {
  const now = options.now ?? (() => new Date());
  return createModuleProgramRuntime({
    transport: options.transport,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.healthCheckTimeoutMs === undefined
      ? {}
      : { healthCheckTimeoutMs: options.healthCheckTimeoutMs }),
    ...(options.readiness === undefined
      ? {}
      : { readiness: options.readiness }),
    ...(options.waitUntil === undefined
      ? {}
      : { waitUntil: options.waitUntil }),
    async acquire(input) {
      const materialization = await planMaterialization(options, input);
      const container = await openContainer(
        options,
        input,
        materialization,
        now
      );
      try {
        await assertMounted(container, materialization.mounts);
        if (materialization.copyIn !== undefined) {
          await container.files.copyIn(materialization.copyIn);
        }
        return toProgramContainer(
          container,
          options.containers,
          mergeLifetime(options.lifetime, input.launch.lifetime)
        );
      } catch (error) {
        return rethrowAfterCleanup(
          error,
          () => container.close(),
          "Module mount validation and cleanup failed"
        );
      }
    },
    async acquireExisting(input: ModuleProgramRuntimeAttachInput) {
      const context = await options.store.loadGatewayContext(
        input.installationId
      );
      if (context === null) {
        throw new ModuleStoreNotFoundError(input.installationId);
      }
      if (
        context.installation.generation !== input.generation ||
        context.installation.contentId !== input.version.contentId
      ) {
        throw new ModuleStoreConflictError(
          "Installation selection or generation changed"
        );
      }
      const container = await options.containers.open(
        input.containerId,
        input.signal
      );
      try {
        return toProgramContainer(
          container,
          options.containers,
          options.lifetime
        );
      } catch (error) {
        return rethrowAfterCleanup(
          error,
          () => container.close(),
          "Module container attach cleanup failed"
        );
      }
    },
  });
}

function toProgramContainer(
  container: Container,
  containers: CreateContainerModuleProgramRuntimeOptions["containers"],
  lifetime: ContainerLifetime | undefined
): ModuleProgramContainer {
  if (container.ports === undefined || container.services === undefined) {
    throw new ModuleProgramRuntimeError(
      "port-unavailable",
      "Module container driver must support endpoints and services"
    );
  }
  const keepOnRelease = lifetime?.whenReleased === "keep";
  return {
    close: () => container.close(),
    detach: () => container.close(),
    id: container.id,
    ports: container.ports,
    services: container.services,
    stop: async () => {
      await container.close();
      if (keepOnRelease) {
        await containers.stop?.(container.id);
      }
    },
  };
}

interface MaterializationPlan {
  readonly copyIn?: Readonly<Record<string, string | Uint8Array>>;
  readonly mounts: readonly ContainerMountInput[];
}

async function planMaterialization(
  options: CreateContainerModuleProgramRuntimeOptions,
  input: Parameters<ModuleProgramRuntimeAdapter["start"]>[0]
): Promise<MaterializationPlan> {
  const supported = supportedMountKinds(options.containers.capabilities);
  const supportsHostDir = supported.includes("host-directory");
  const supportsVolume = supported.includes("volume");

  const mounts: ContainerMountInput[] = [];
  const copyIn: Record<string, string | Uint8Array> = {};

  const checkout =
    options.checkouts === undefined
      ? undefined
      : await options.checkouts.ensure({
          version: input.version,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });

  if (supportsHostDir && checkout?.hostPath !== undefined) {
    mounts.push({
      access: "read-only",
      id: "program",
      source: { kind: "host-directory", path: checkout.hostPath },
      target: MODULE_PROGRAM_ROOT,
    });
  } else if (supportsVolume && checkout?.volumeName !== undefined) {
    mounts.push({
      access: "read-only",
      id: "program",
      source: { kind: "volume", name: checkout.volumeName },
      target: MODULE_PROGRAM_ROOT,
    });
  } else {
    const programFiles = await loadProgramFiles(
      options,
      checkout,
      input.version,
      input.signal
    );
    for (const [relativePath, content] of Object.entries(programFiles)) {
      copyIn[`${MODULE_PROGRAM_ROOT}/${relativePath}`] = content;
    }
  }

  addInstallationFilesMaterialization({
    copyIn,
    files: input.files,
    installationId: input.installationId,
    mounts,
    persistence: input.launch.files,
    supportsHostDir,
    supportsVolume,
  });

  return {
    ...(Object.keys(copyIn).length === 0 ? {} : { copyIn }),
    mounts,
  };
}

function addInstallationFilesMaterialization(input: {
  readonly copyIn: Record<string, string | Uint8Array>;
  readonly files: PreparedInstallationFiles;
  readonly installationId: InstallationId;
  readonly mounts: ContainerMountInput[];
  readonly persistence: ModuleFilesPersistence;
  readonly supportsHostDir: boolean;
  readonly supportsVolume: boolean;
}): void {
  if (input.supportsHostDir && input.files.hostPath !== undefined) {
    input.mounts.push({
      access: "read-write",
      id: "installation-files",
      source: { kind: "host-directory", path: input.files.hostPath },
      target: MODULE_FILES_ROOT,
    });
    return;
  }
  if (
    input.supportsVolume &&
    (input.files.volumeName !== undefined ||
      input.persistence === "installation")
  ) {
    input.mounts.push({
      access: "read-write",
      id: "installation-files",
      source: {
        kind: "volume",
        name:
          input.files.volumeName ??
          defaultInstallationVolumeName(input.installationId),
      },
      target: MODULE_FILES_ROOT,
    });
    return;
  }
  if (input.files.files !== undefined) {
    for (const [relativePath, content] of Object.entries(input.files.files)) {
      input.copyIn[`${MODULE_FILES_ROOT}/${relativePath}`] = content;
    }
  }
}

function supportedMountKinds(
  capabilities: Containers["capabilities"] | undefined
): readonly MountSource["kind"][] {
  if (capabilities === undefined) {
    return ["host-directory"];
  }
  return capabilities.mounts ?? [];
}

function defaultInstallationVolumeName(installationId: InstallationId): string {
  const sanitized = installationId
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]/g, "-")
    .slice(0, 120);
  return `foundry-module-files-${sanitized || "default"}`;
}

async function loadProgramFiles(
  options: CreateContainerModuleProgramRuntimeOptions,
  checkout: PreparedModuleCheckout | undefined,
  version: ModuleVersion,
  signal: AbortSignal | undefined
): Promise<Readonly<Record<string, string | Uint8Array>>> {
  if (checkout?.files !== undefined) {
    return checkout.files;
  }
  if (options.artifacts === undefined) {
    throw new ModuleProgramRuntimeError(
      "mount-mismatch",
      "Sandbox driver does not support host-directory mounts; supply artifacts or portable checkout files for copyIn materialization"
    );
  }
  signal?.throwIfAborted();
  const content = await options.artifacts.getContent(version.contentId);
  if (content?.state !== "frozen" || content.digest !== version.digest) {
    throw new ModuleProgramRuntimeError(
      "mount-mismatch",
      `Content ${version.contentId} does not match the selected version`
    );
  }
  const files: Record<string, Uint8Array> = {};
  for (const [filePath, entry] of Object.entries(content.tree)) {
    if (!filePath.startsWith(OUTPUTS_PREFIX) || entry.type !== "file") {
      continue;
    }
    signal?.throwIfAborted();
    if (
      filePath.includes("\\") ||
      filePath.includes("\0") ||
      filePath
        .split("/")
        .some((part) => part === ".." || part === "." || part === "")
    ) {
      throw new ModuleProgramRuntimeError(
        "mount-mismatch",
        `Unsupported Module output path ${JSON.stringify(filePath)}`
      );
    }
    const read = await options.artifacts.readFile(content.id, filePath);
    if (read === null || (await sha256Hex(read.blob)) !== entry.digest) {
      throw new ModuleProgramRuntimeError(
        "mount-mismatch",
        `Module output ${JSON.stringify(filePath)} failed byte verification`
      );
    }
    files[filePath] = read.blob;
  }
  if (Object.keys(files).length === 0) {
    throw new ModuleProgramRuntimeError(
      "mount-mismatch",
      `Content ${version.contentId} has no runnable outputs`
    );
  }
  return files;
}

async function openContainer(
  options: CreateContainerModuleProgramRuntimeOptions,
  input: Parameters<ModuleProgramRuntimeAdapter["start"]>[0],
  materialization: MaterializationPlan,
  now: () => Date
): Promise<Container> {
  const context = await options.store.loadGatewayContext(input.installationId);
  if (context === null) {
    throw new ModuleStoreNotFoundError(input.installationId);
  }
  if (
    context.installation.generation !== input.generation ||
    context.installation.contentId !== input.version.contentId
  ) {
    throw new ModuleStoreConflictError(
      "Installation selection or generation changed"
    );
  }
  const authorization = options.authorization ?? options.store.authorization;
  const network = await networkAccessRequest(input.version.manifest);
  let networkPermit: Permit | undefined;
  let destinations: NonNullable<typeof network>["destinations"] | null = null;
  if (network !== null) {
    input.signal?.throwIfAborted();
    const outcome = await authorization.authorize(
      moduleCapabilityAccessRequest({
        capability: network.capability,
        constraintsDigest: network.constraintsDigest,
        installationId: input.installationId,
        version: network.version,
      }),
      `network:${input.installationId}:${input.generation}:${crypto.randomUUID()}`,
      { openPending: false }
    );
    if (outcome.kind === "permitted") {
      networkPermit = outcome.permit;
      ({ destinations } = network);
    }
  }
  const lifetime = mergeLifetime(options.lifetime, input.launch.lifetime);
  const spec = moduleRuntimeSpec({
    ...(options.image === undefined ? {} : { image: options.image }),
    installationId: input.installationId,
    ...(lifetime === undefined ? {} : { lifetime }),
    mounts: materialization.mounts,
    network:
      destinations === null
        ? "none"
        : {
            destinations: destinations.map((destination) => ({
              ...destination,
            })),
            mode: "allowlist",
          },
    resources: input.launch.resources,
  });
  let container: Container;
  try {
    const existing = context.installation.containerId;
    if (
      existing !== null &&
      (await options.containers.get(existing)) !== undefined
    ) {
      await options.containers.restart(existing, spec, input.signal);
      container = await options.containers.open(existing, input.signal);
    } else {
      container = await options.containers.start(spec, input.signal);
      try {
        await options.store.setInstallationContainerId({
          containerId: container.id,
          expectedGeneration: input.generation,
          installationId: input.installationId,
          now: now(),
        });
      } catch (error) {
        return await rethrowAfterCleanup(
          error,
          async () => {
            await container.close();
            if ((await options.containers.get(container.id)) !== undefined) {
              await options.containers.remove(container.id);
            }
          },
          "Module container linking and cleanup failed"
        );
      }
    }
  } catch (error) {
    networkPermit?.release();
    throw error;
  }
  if (networkPermit === undefined) {
    return container;
  }
  return bindNetworkPermit(
    container,
    networkPermit,
    options.containers,
    options.waitUntil
  );
}

function bindNetworkPermit(
  container: Container,
  permit: Permit,
  containers: CreateContainerModuleProgramRuntimeOptions["containers"],
  waitUntil?: WaitUntil
): Container {
  const background = createBackgroundTasks(waitUntil);
  let closed = false;
  const cutEgress = () => {
    if (closed) {
      return;
    }
    closed = true;
    permit.release();
    background.track(
      Promise.allSettled([
        container.close(),
        containers.stop?.(container.id) ?? Promise.resolve(),
      ])
    );
  };
  if (permit.signal.aborted) {
    cutEgress();
  } else {
    permit.signal.addEventListener("abort", cutEgress, { once: true });
  }
  return new Proxy(container, {
    get(target, property, receiver) {
      if (property === "close") {
        return async () => {
          closed = true;
          permit.signal.removeEventListener("abort", cutEgress);
          permit.release();
          await target.close();
          await background.drain();
        };
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function mergeLifetime(
  base: ContainerLifetime | undefined,
  override: ContainerLifetime | undefined
): ContainerLifetime | undefined {
  const merged: {
    idleTimeoutMs?: number;
    ttlMs?: number;
    whenReleased?: "stop" | "keep";
  } = {
    ...(base?.idleTimeoutMs === undefined
      ? {}
      : { idleTimeoutMs: base.idleTimeoutMs }),
    ...(base?.ttlMs === undefined ? {} : { ttlMs: base.ttlMs }),
    ...(base?.whenReleased === undefined
      ? {}
      : { whenReleased: base.whenReleased }),
    ...(override?.idleTimeoutMs === undefined
      ? {}
      : { idleTimeoutMs: override.idleTimeoutMs }),
    ...(override?.ttlMs === undefined ? {} : { ttlMs: override.ttlMs }),
    ...(override?.whenReleased === undefined
      ? {}
      : { whenReleased: override.whenReleased }),
  };
  return Object.keys(merged).length === 0 ? undefined : Object.freeze(merged);
}

function moduleRuntimeSpec(input: {
  readonly image?: string;
  readonly installationId: InstallationId;
  readonly lifetime?: ContainerLifetime;
  readonly mounts: readonly ContainerMountInput[];
  readonly network: ContainerSpecInput["network"];
  readonly resources: ModuleProgramResources;
}): ContainerSpecInput {
  return {
    expose: [{ port: MODULE_PROGRAM_PORT }],
    image: input.image ?? "docker.io/oven/bun:1-slim",
    labels: { "com.foundry.installation": input.installationId },
    ...(input.lifetime === undefined ? {} : { lifetime: input.lifetime }),
    ...(input.mounts.length === 0 ? {} : { mounts: [...input.mounts] }),
    network: input.network,
    publicEnvironment: {
      NODE_ENV: "production",
      PORT: String(MODULE_PROGRAM_PORT),
    },
    resources: {
      cpus: input.resources.cpus,
      memoryBytes: input.resources.memoryBytes,
      pids: 256,
    },
    workdir: MODULE_PROGRAM_ROOT,
  };
}

async function assertMounted(
  container: Container,
  expectedMounts: readonly ContainerMountInput[]
): Promise<void> {
  if (expectedMounts.length === 0) {
    return;
  }
  const mounts = (await container.volumes?.list()) ?? [];
  for (const expected of expectedMounts) {
    if (
      !mounts.some(
        (mount) =>
          mount.target === expected.target && mount.access === expected.access
      )
    ) {
      throw new ModuleProgramRuntimeError(
        "mount-mismatch",
        `Module container has no ${expected.access} mount at ${expected.target}`
      );
    }
  }
}
