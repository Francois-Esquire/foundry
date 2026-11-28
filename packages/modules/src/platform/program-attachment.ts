import type { ContentId } from "@foundry/artifacts";
import type { OwnerLiveness } from "@foundry/lib/process-identity";
import type {
  Installation,
  InstallationId,
  ModuleVersion,
  RuntimeInstanceId,
} from "../domain";
import { runtimeInstanceIdSchema } from "../domain";
import type {
  ModuleGateway,
  ModuleGatewaySession,
  ModuleRuntimeIdentity,
} from "../gateway/types";
import type { ModuleCommands } from "../modules";
import type {
  ModuleProgramRuntimeAdapter,
  ModuleProgramRuntimeHandle,
} from "./contracts";
import {
  ModuleProgramSupervisorError,
  supervisorError,
} from "./program-supervisor-errors";
import { attempt, encodeProcessHolder } from "./program-teardown";

export interface ActiveProgramRecord {
  readonly handle: ModuleProgramRuntimeHandle;
  readonly runtime: ModuleRuntimeIdentity;
  readonly session: ModuleGatewaySession;
}

export function resolveSupervisorHolder(options: {
  readonly holder?: string;
  readonly leaseTtlMs?: number;
  readonly liveness?: OwnerLiveness;
}): string | null {
  if (options.holder !== undefined) {
    return options.holder;
  }
  if (options.liveness !== undefined) {
    return encodeProcessHolder(options.liveness.identity());
  }
  if (options.leaseTtlMs !== undefined) {
    return crypto.randomUUID();
  }
  return null;
}

export async function attachLiveProgram(input: {
  readonly expectedGeneration?: number;
  readonly gateway: ModuleGateway;
  readonly holder: string | null;
  readonly installationId: InstallationId;
  readonly leaseExpiresAt: (now: Date) => Date | null;
  readonly leaseTtlMs: number | undefined;
  readonly loadVersion: (
    installation: Installation,
    contentId: ContentId
  ) => Promise<ModuleVersion>;
  readonly now: () => Date;
  readonly runtime: ModuleProgramRuntimeAdapter;
  readonly signal: AbortSignal;
  readonly store: Pick<
    ModuleCommands,
    "loadGatewayContext" | "setInstallationLease"
  >;
}): Promise<ActiveProgramRecord> {
  const attachRuntime = input.runtime.attach;
  if (attachRuntime === undefined) {
    throw supervisorError(
      "attach-failed",
      "Module Program runtime adapter does not support attach"
    );
  }
  const { containerId, installation, runtimeInstanceId, version } =
    await loadAttachTarget(input);

  let handle: ModuleProgramRuntimeHandle | undefined;
  let session: ModuleGatewaySession | undefined;
  try {
    handle = await attachRuntime({
      containerId,
      generation: installation.generation,
      installationId: installation.id,
      runtimeInstanceId,
      signal: input.signal,
      version,
    });
    input.signal.throwIfAborted();
    const runtime: ModuleRuntimeIdentity = Object.freeze({
      contentId: version.contentId,
      generation: installation.generation,
      installationId: installation.id,
      runtimeInstanceId: handle.runtimeInstanceId,
    });
    session = await input.gateway.connect({
      capabilities: version.manifest.capabilities,
      runtime,
      transport: handle.transport,
    });
    input.signal.throwIfAborted();
    await recordAttachedLease(input, installation, handle.runtimeInstanceId);
    return Object.freeze({ handle, runtime, session });
  } catch (error) {
    await cleanupFailedAttach(session, handle);
    if (error instanceof ModuleProgramSupervisorError) {
      throw error;
    }
    throw supervisorError(
      "attach-failed",
      `Could not attach to Installation ${input.installationId}: ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }
}

export async function detachLiveProgram(input: {
  readonly active: ActiveProgramRecord;
  readonly installationId: InstallationId;
  readonly reason: string;
}): Promise<void> {
  const failures: unknown[] = [];
  await attempt(() => input.active.session.close(input.reason), failures);
  await attempt(
    () =>
      input.active.handle.detach === undefined
        ? input.active.handle.transport.close(input.reason)
        : input.active.handle.detach(input.reason),
    failures
  );
  if (failures.length > 0) {
    throw supervisorError(
      "teardown-failed",
      `Could not cleanly detach Installation ${input.installationId}`,
      failures[0]
    );
  }
}

async function loadAttachTarget(input: {
  readonly expectedGeneration?: number;
  readonly installationId: InstallationId;
  readonly loadVersion: (
    installation: Installation,
    contentId: ContentId
  ) => Promise<ModuleVersion>;
  readonly store: Pick<ModuleCommands, "loadGatewayContext">;
}) {
  const context = await input.store.loadGatewayContext(input.installationId);
  if (context === null) {
    throw supervisorError(
      "installation-not-found",
      `Installation ${input.installationId} was not found`
    );
  }
  const { installation } = context;
  if (
    input.expectedGeneration !== undefined &&
    installation.generation !== input.expectedGeneration
  ) {
    throw supervisorError(
      "stale-generation",
      `Installation generation is ${installation.generation}, not ${input.expectedGeneration}`
    );
  }
  if (installation.status !== "active") {
    throw supervisorError(
      "attach-failed",
      `Installation ${input.installationId} is ${installation.status} and cannot be attached`
    );
  }
  const containerId =
    installation.containerId ?? installation.runtimeInstanceId;
  if (containerId === null) {
    throw supervisorError(
      "attach-failed",
      `Installation ${input.installationId} has no live container or runtime instance to attach`
    );
  }
  const runtimeInstanceId =
    installation.runtimeInstanceId ??
    runtimeInstanceIdSchema.parse(containerId);
  const version = await input.loadVersion(installation, installation.contentId);
  return { containerId, installation, runtimeInstanceId, version };
}

async function recordAttachedLease(
  input: {
    readonly holder: string | null;
    readonly leaseExpiresAt: (now: Date) => Date | null;
    readonly leaseTtlMs: number | undefined;
    readonly now: () => Date;
    readonly store: Pick<ModuleCommands, "setInstallationLease">;
  },
  installation: Installation,
  runtimeInstanceId: RuntimeInstanceId
): Promise<void> {
  if (
    input.holder === null &&
    input.leaseTtlMs === undefined &&
    installation.runtimeInstanceId === runtimeInstanceId
  ) {
    return;
  }
  const now = input.now();
  await input.store.setInstallationLease({
    expectedGeneration: installation.generation,
    holder: input.holder,
    installationId: installation.id,
    leaseExpiresAt: input.leaseExpiresAt(now),
    now,
    runtimeInstanceId,
  });
}

async function cleanupFailedAttach(
  session: ModuleGatewaySession | undefined,
  handle: ModuleProgramRuntimeHandle | undefined
): Promise<void> {
  await session?.close("Program attach failed").catch(() => undefined);
  if (handle === undefined) {
    return;
  }
  await (handle.detach === undefined
    ? handle.transport.close("Program attach failed")
    : handle.detach("Program attach failed")
  ).catch(() => undefined);
}
