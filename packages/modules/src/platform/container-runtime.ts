import type { ArtifactSubstrate } from "@foundry/artifacts";
import type { Authorization, Permit } from "@foundry/authorization";
import { sha256Hex } from "@foundry/lib/digest";
import { type Clock, systemClock } from "@foundry/lib/time";
import type {
  Container,
  ContainerLifetime,
  ContainerMountInput,
  ContainerSpecInput,
  Containers,
  MountSource,
  NetworkPolicy,
} from "@foundry/sandbox";
import { createBackgroundTasks, type WaitUntil } from "../background-tasks";
import type { InstallationId, ModuleVersion } from "../domain";
import { ModuleStoreConflictError, ModuleStoreNotFoundError } from "../errors";
import { moduleCapabilityAccessRequest, networkAccessRequest } from "../grants";
import type { ModuleCommands } from "../modules";
import { mergeContainerLifetime } from "./activation";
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
    "capabilities" | "get" | "start" | "restart" | "open" | "delete"
  > &
    Partial<Pick<Containers, "stop">>;
  readonly fetch?: CreateModuleProgramRuntimeOptions["fetch"];
  readonly healthCheckTimeoutMs?: number;
  readonly image?: string;
  readonly lifetime?: ContainerLifetime;
  readonly now?: Clock;
  readonly readiness?: CreateModuleProgramRuntimeOptions["readiness"];
  readonly store: Pick<
    ModuleCommands,
    "authorization" | "getGatewayContext" | "setInstallationContainerId"
  >;
  readonly transport: CreateModuleProgramRuntimeOptions["transport"];
  readonly waitUntil?: WaitUntil;
}

export function createContainerModuleProgramRuntime(
  options: CreateContainerModuleProgramRuntimeOptions
): ModuleProgramRuntimeAdapter {
  const now = options.now ?? systemClock;
  return createModuleProgramRuntime({
    transport: options.transport,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.healthCheckTimeoutMs === undefined
      ? {}
      : { healthCheckTimeoutMs: options.healthCheckTimeoutMs }),
    now,
    ...(options.readiness === undefined
      ? {}
      : { readiness: options.readiness }),
    ...(options.waitUntil === undefined
      ? {}
      : { waitUntil: options.waitUntil }),
    async acquire(input) {
      const materialization = await planMaterialization(options, input);
      const effectiveLifetime = mergeContainerLifetime(
        options.lifetime,
        input.launch.lifetime
      );
      const opened = await openContainer(
        options,
        input,
        materialization,
        effectiveLifetime,
        now
      );
      try {
        await assertMounted(opened.container, materialization.mounts);
        if (materialization.copyIn !== undefined) {
          await opened.container.files.copyIn(materialization.copyIn);
        }
        return toProgramContainer(
          opened.container,
          options.containers,
          effectiveLifetime,
          opened.hasNetworkEgress
        );
      } catch (error) {
        return rethrowAfterCleanup(
          error,
          () => opened.container.close(),
          "Module mount validation and cleanup failed"
        );
      }
    },
    async acquireExisting(input: ModuleProgramRuntimeAttachInput) {
      await loadSelectedContext(options.store, {
        containerId: input.containerId,
        generation: input.generation,
        installationId: input.installationId,
        version: input.version,
      });
      const existingRow = await options.containers.get(input.containerId);
      const persisted = parsePersistedSpec(existingRow?.spec);
      const effectiveLifetime = mergeContainerLifetime(
        options.lifetime,
        persisted?.lifetime
      );
      const containerHasNetwork =
        persisted?.network !== undefined && persisted.network !== "none";

      let networkPermit: Permit | undefined;
      if (containerHasNetwork) {
        const authorized = await authorizeNetworkEgress({
          authorization: options.authorization ?? options.store.authorization,
          generation: input.generation,
          installationId: input.installationId,
          manifest: input.version.manifest,
          signal: input.signal,
        });
        if (authorized.permit === undefined) {
          return await cutRevokedEgress(options.containers, input.containerId);
        }
        networkPermit = authorized.permit;
      }

      let container: Container;
      try {
        container = await options.containers.open(
          input.containerId,
          input.signal
        );
      } catch (error) {
        networkPermit?.release();
        throw error;
      }

      const bound =
        networkPermit === undefined
          ? container
          : bindNetworkPermit(container, networkPermit, {
              containers: options.containers,
              keepOnRelease: effectiveLifetime?.whenReleased === "keep",
              waitUntil: options.waitUntil,
            });
      try {
        return toProgramContainer(
          bound,
          options.containers,
          effectiveLifetime,
          containerHasNetwork
        );
      } catch (error) {
        return rethrowAfterCleanup(
          error,
          () => bound.close(),
          "Module container attach cleanup failed"
        );
      }
    },
  });
}

function toProgramContainer(
  container: Container,
  containers: CreateContainerModuleProgramRuntimeOptions["containers"],
  lifetime: ContainerLifetime | undefined,
  hasNetworkEgress: boolean
): ModuleProgramContainer {
  if (container.ports === undefined || container.services === undefined) {
    throw new ModuleProgramRuntimeError(
      "port-unavailable",
      "Module container driver must support endpoints and services"
    );
  }
  const keepOnRelease = lifetime?.whenReleased === "keep";
  const detachFailure = detachFailureReason(lifetime, hasNetworkEgress);
  const assertDetachable = () => {
    if (detachFailure !== undefined) {
      throw new ModuleProgramRuntimeError("detach-unsupported", detachFailure);
    }
  };
  return {
    assertDetachable,
    close: () => container.close(),
    detach: async () => {
      assertDetachable();
      await container.close();
    },
    id: container.id,
    ports: container.ports,
    services: container.services,
    stop: keepOnRelease
      ? () => closeAndStopRetained(container, containers)
      : () => container.close(),
  };
}

async function closeAndStopRetained(
  container: Container,
  containers: CreateContainerModuleProgramRuntimeOptions["containers"]
): Promise<void> {
  const failures: unknown[] = [];
  await container.close().catch((error: unknown) => {
    failures.push(error);
  });
  await containers.stop?.(container.id).catch((error: unknown) => {
    failures.push(error);
  });
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(
      failures,
      "Module container close and stop both failed"
    );
  }
}

async function cutRevokedEgress(
  containers: CreateContainerModuleProgramRuntimeOptions["containers"],
  containerId: string
): Promise<never> {
  if (containers.stop === undefined) {
    throw new ModuleProgramRuntimeError(
      "network-unauthorized",
      `Module network grant is no longer permitted, and containment failed: the container driver cannot stop detached container ${containerId}`
    );
  }
  const stopFailure = await containers.stop(containerId).then(
    () => undefined,
    (error: unknown) => ({ error })
  );
  if (stopFailure !== undefined) {
    throw new ModuleProgramRuntimeError(
      "network-unauthorized",
      `Module network grant is no longer permitted, and containment failed: stopping detached container ${containerId} did not succeed`,
      { cause: stopFailure.error }
    );
  }
  throw new ModuleProgramRuntimeError(
    "network-unauthorized",
    "Module network grant is no longer permitted; detached container egress has been cut"
  );
}

function detachFailureReason(
  lifetime: ContainerLifetime | undefined,
  hasNetworkEgress: boolean
): string | undefined {
  if (lifetime?.whenReleased !== "keep") {
    return 'Container cannot be non-destructively detached unless lifetime.whenReleased is "keep"';
  }
  if (
    hasNetworkEgress &&
    lifetime.ttlMs === undefined &&
    lifetime.idleTimeoutMs === undefined
  ) {
    return "Detaching a container with network allowlist egress requires a bounded lifetime (ttlMs or idleTimeoutMs)";
  }
  return undefined;
}

async function loadSelectedContext(
  store: CreateContainerModuleProgramRuntimeOptions["store"],
  input: {
    readonly containerId?: string;
    readonly generation: number;
    readonly installationId: InstallationId;
    readonly version: Pick<ModuleVersion, "contentId">;
  }
) {
  const context = await store.getGatewayContext(input.installationId);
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
  if (
    input.containerId !== undefined &&
    context.installation.containerId !== input.containerId
  ) {
    throw new ModuleStoreConflictError(
      `Installation ${input.installationId} container is ${String(context.installation.containerId)}, not ${input.containerId}`
    );
  }
  return context;
}

async function authorizeNetworkEgress(input: {
  readonly authorization: Authorization;
  readonly generation: number;
  readonly installationId: InstallationId;
  readonly manifest: ModuleVersion["manifest"];
  readonly signal?: AbortSignal;
}): Promise<{
  readonly destinations:
    | NonNullable<
        Awaited<ReturnType<typeof networkAccessRequest>>
      >["destinations"]
    | null;
  readonly permit: Permit | undefined;
}> {
  const network = await networkAccessRequest(input.manifest);
  if (network === null) {
    return { destinations: null, permit: undefined };
  }
  input.signal?.throwIfAborted();
  const outcome = await input.authorization.authorize(
    moduleCapabilityAccessRequest({
      capability: network.capability,
      constraintsDigest: network.constraintsDigest,
      installationId: input.installationId,
      version: network.version,
    }),
    `network:${input.installationId}:${input.generation}:${crypto.randomUUID()}`,
    { openPending: false }
  );
  if (outcome.kind !== "permitted") {
    return { destinations: null, permit: undefined };
  }
  return { destinations: network.destinations, permit: outcome.permit };
}

function parsePersistedSpec(
  raw: string | undefined
):
  | { readonly lifetime?: ContainerLifetime; readonly network?: NetworkPolicy }
  | undefined {
  if (raw === undefined) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new Error("Persisted container specification is unreadable", {
      cause,
    });
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Persisted container specification is invalid");
  }
  return parsed as {
    readonly lifetime?: ContainerLifetime;
    readonly network?: NetworkPolicy;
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

  await addInstallationFilesMaterialization({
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

async function addInstallationFilesMaterialization(input: {
  readonly copyIn: Record<string, string | Uint8Array>;
  readonly files: PreparedInstallationFiles;
  readonly installationId: InstallationId;
  readonly mounts: ContainerMountInput[];
  readonly persistence: ModuleFilesPersistence;
  readonly supportsHostDir: boolean;
  readonly supportsVolume: boolean;
}): Promise<void> {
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
          (await defaultInstallationVolumeName(input.installationId)),
      },
      target: MODULE_FILES_ROOT,
    });
    return;
  }
  if (input.persistence === "installation") {
    throw new ModuleProgramRuntimeError(
      "mount-mismatch",
      'Installation requires durable persistence ("installation"), but no durable host-directory or volume mount is supported'
    );
  }
  if (input.files.files !== undefined) {
    for (const [relativePath, content] of Object.entries(input.files.files)) {
      input.copyIn[`${MODULE_FILES_ROOT}/${relativePath}`] = content;
    }
  }
}

function supportedMountKinds(
  capabilities: Containers["capabilities"]
): readonly MountSource["kind"][] {
  return capabilities.mounts ?? [];
}

async function defaultInstallationVolumeName(
  installationId: InstallationId
): Promise<string> {
  const sanitized = installationId
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]/g, "-")
    .slice(0, 120);
  return `foundry-module-files-${sanitized || "default"}-${await sha256Hex(new TextEncoder().encode(installationId))}`;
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
  lifetime: ContainerLifetime | undefined,
  now: Clock
): Promise<{
  readonly container: Container;
  readonly hasNetworkEgress: boolean;
}> {
  const context = await loadSelectedContext(options.store, {
    generation: input.generation,
    installationId: input.installationId,
    version: input.version,
  });
  const { destinations, permit: networkPermit } = await authorizeNetworkEgress({
    authorization: options.authorization ?? options.store.authorization,
    generation: input.generation,
    installationId: input.installationId,
    manifest: input.version.manifest,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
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
      (await options.containers.get(existing)) !== null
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
            if ((await options.containers.get(container.id)) !== null) {
              await options.containers.delete(container.id);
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
  const hasNetworkEgress = networkPermit !== undefined;
  return {
    container:
      networkPermit === undefined
        ? container
        : bindNetworkPermit(container, networkPermit, {
            containers: options.containers,
            keepOnRelease: lifetime?.whenReleased === "keep",
            waitUntil: options.waitUntil,
          }),
    hasNetworkEgress,
  };
}

function bindNetworkPermit(
  container: Container,
  permit: Permit,
  options: {
    readonly containers: CreateContainerModuleProgramRuntimeOptions["containers"];
    readonly keepOnRelease: boolean;
    readonly waitUntil: WaitUntil | undefined;
  }
): Container {
  const background = createBackgroundTasks(options.waitUntil);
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
        stopAfterRevocation(container.id, options),
      ]).then((results) => {
        for (const result of results) {
          if (result.status === "rejected") {
            console.warn(
              `[module-program] ${container.id} egress cut after network permit revocation failed:`,
              result.reason
            );
          }
        }
      })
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

function stopAfterRevocation(
  containerId: string,
  options: {
    readonly containers: CreateContainerModuleProgramRuntimeOptions["containers"];
    readonly keepOnRelease: boolean;
  }
): Promise<void> {
  if (options.containers.stop !== undefined) {
    return options.containers.stop(containerId);
  }
  if (options.keepOnRelease) {
    return Promise.reject(
      new Error(
        `Container driver cannot stop retained container ${containerId}; it may still have network egress`
      )
    );
  }
  return Promise.resolve();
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
