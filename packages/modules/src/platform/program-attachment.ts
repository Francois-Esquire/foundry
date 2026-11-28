import type { ContentId } from "@foundry/artifacts";
import type { Clock, Timestamp } from "@foundry/lib/time";
import type {
  Installation,
  InstallationId,
  ModuleVersion,
  RuntimeInstanceId,
} from "../domain";
import { runtimeInstanceIdSchema } from "../domain";
import { ModuleStoreConflictError, ModuleStoreNotFoundError } from "../errors";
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
  canClaimInstallationLease,
  leaseExpiryAt,
  type ResolvedModuleOwnership,
} from "./ownership";
import { ModuleProgramRuntimeError } from "./program-runtime";
import {
  ModuleProgramSupervisorError,
  supervisorError,
} from "./program-supervisor-errors";
import { attempt } from "./program-teardown";

export interface ActiveProgramRecord {
  readonly handle: ModuleProgramRuntimeHandle;
  leaseExpiresAt: Date | null;
  readonly runtime: ModuleRuntimeIdentity;
  readonly session: ModuleGatewaySession;
  stopRenewal?: () => void;
}

export function startLeaseRenewal(input: {
  readonly active: ActiveProgramRecord;
  readonly installationId: InstallationId;
  readonly now: Clock;
  readonly onLeaseLost: (active: ActiveProgramRecord) => void;
  readonly ownership: ResolvedModuleOwnership;
  readonly store: Pick<ModuleCommands, "setInstallationLease">;
}): () => void {
  const { ownership } = input;
  if (
    ownership.policy.kind !== "lease" ||
    ownership.holder === null ||
    ownership.renewIntervalMs === undefined
  ) {
    return () => undefined;
  }
  const { holder, renewIntervalMs } = ownership;
  let stopped = false;
  let inFlight = false;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;

  const unrefTimer = (
    handle: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>
  ) => {
    if (
      typeof handle === "object" &&
      handle !== null &&
      "unref" in handle &&
      typeof handle.unref === "function"
    ) {
      handle.unref();
    }
  };

  const clearTimers = () => {
    clearInterval(timer);
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
  };

  const loseLease = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    clearTimers();
    input.onLeaseLost(input.active);
  };

  const isExpiredAt = (now: Timestamp): boolean => {
    const expiresAt = input.active.leaseExpiresAt;
    if (expiresAt === null) {
      return false;
    }
    const ms = expiresAt.getTime();
    return Number.isNaN(ms) || ms <= now;
  };

  const armExpiryTimer = () => {
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
    const expiresAt = input.active.leaseExpiresAt;
    if (stopped || expiresAt === null) {
      return;
    }
    const ms = expiresAt.getTime();
    if (Number.isNaN(ms)) {
      loseLease();
      return;
    }
    const delayMs = Math.max(0, ms - input.now());
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined;
      if (!stopped && isExpiredAt(input.now())) {
        loseLease();
      }
    }, delayMs);
    unrefTimer(expiryTimer);
  };

  const tick = () => {
    if (stopped) {
      return;
    }
    const nextNow = input.now();
    if (isExpiredAt(nextNow)) {
      loseLease();
      return;
    }
    if (inFlight) {
      return;
    }
    inFlight = true;
    const expectedLeaseExpiresAt = input.active.leaseExpiresAt;
    const nextLeaseExpiresAt = leaseExpiryAt(ownership, nextNow);
    input.store
      .setInstallationLease({
        expectedGeneration: input.active.runtime.generation,
        expectedHolder: holder,
        expectedLeaseExpiresAt,
        holder,
        installationId: input.installationId,
        leaseExpiresAt: nextLeaseExpiresAt,
        now: nextNow,
        runtimeInstanceId: input.active.runtime.runtimeInstanceId,
      })
      .then(
        () => {
          if (!stopped) {
            input.active.leaseExpiresAt = nextLeaseExpiresAt;
            armExpiryTimer();
          }
        },
        (error: unknown) => {
          if (stopped) {
            return;
          }
          if (
            error instanceof ModuleStoreConflictError ||
            error instanceof ModuleStoreNotFoundError ||
            isExpiredAt(input.now())
          ) {
            loseLease();
          }
        }
      )
      .finally(() => {
        inFlight = false;
      });
  };

  const timer = setInterval(tick, renewIntervalMs);
  unrefTimer(timer);
  armExpiryTimer();
  return () => {
    stopped = true;
    clearTimers();
  };
}

export async function attachLiveProgram(input: {
  readonly expectedGeneration?: number;
  readonly gateway: ModuleGateway;
  readonly installationId: InstallationId;
  readonly loadVersion: (
    installation: Installation,
    contentId: ContentId
  ) => Promise<ModuleVersion>;
  readonly now: Clock;
  readonly ownership: ResolvedModuleOwnership;
  readonly runtime: ModuleProgramRuntimeAdapter;
  readonly signal: AbortSignal;
  readonly store: Pick<
    ModuleCommands,
    "getGatewayContext" | "setInstallationLease"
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
    const leaseExpiresAt = await recordAttachedLease(
      input,
      installation,
      handle.runtimeInstanceId
    );
    return { handle, leaseExpiresAt, runtime, session };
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
  readonly now: Clock;
  readonly ownership: ResolvedModuleOwnership;
  readonly reason: string;
  readonly store: Pick<ModuleCommands, "setInstallationLease">;
}): Promise<void> {
  const { active } = input;
  assertHandleDetachable(input.installationId, active.handle);

  active.stopRenewal?.();
  const failures: unknown[] = [];
  await attempt(() => active.session.close(input.reason), failures);
  await attempt(
    () =>
      active.handle.detach === undefined
        ? Promise.resolve()
        : active.handle.detach(input.reason),
    failures
  );
  if (input.ownership.holder !== null) {
    const detachNow = input.now();
    const detachedLeaseExpiry =
      input.ownership.ttlMs === undefined
        ? active.leaseExpiresAt
        : leaseExpiryAt(input.ownership, detachNow);
    await input.store
      .setInstallationLease({
        expectedGeneration: active.runtime.generation,
        expectedHolder: input.ownership.holder,
        expectedLeaseExpiresAt: active.leaseExpiresAt,
        holder: null,
        installationId: input.installationId,
        leaseExpiresAt: detachedLeaseExpiry,
        now: detachNow,
        runtimeInstanceId: active.runtime.runtimeInstanceId,
      })
      .catch((error: unknown) => {
        if (
          !(
            error instanceof ModuleStoreConflictError ||
            error instanceof ModuleStoreNotFoundError
          )
        ) {
          failures.push(error);
        }
      });
  }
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
  readonly now: Clock;
  readonly ownership: ResolvedModuleOwnership;
  readonly store: Pick<ModuleCommands, "getGatewayContext">;
}) {
  const context = await input.store.getGatewayContext(input.installationId);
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
  if (
    !canClaimInstallationLease(
      installation,
      input.ownership.holder,
      input.now()
    )
  ) {
    throw supervisorError(
      "attach-failed",
      `Installation ${input.installationId} is currently held by ${String(installation.holder)}`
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
    readonly now: Clock;
    readonly ownership: ResolvedModuleOwnership;
    readonly store: Pick<ModuleCommands, "setInstallationLease">;
  },
  installation: Installation,
  runtimeInstanceId: RuntimeInstanceId
): Promise<Date | null> {
  const { ownership } = input;
  const now = input.now();
  const nextLeaseExpiresAt = leaseExpiryAt(ownership, now);
  if (
    ownership.holder === null &&
    nextLeaseExpiresAt === null &&
    installation.holder === null &&
    installation.leaseExpiresAt === null &&
    installation.runtimeInstanceId === runtimeInstanceId
  ) {
    return null;
  }
  await input.store.setInstallationLease({
    expectedGeneration: installation.generation,
    expectedHolder: installation.holder,
    expectedLeaseExpiresAt: installation.leaseExpiresAt,
    holder: ownership.holder,
    installationId: installation.id,
    leaseExpiresAt: nextLeaseExpiresAt,
    now,
    runtimeInstanceId,
  });
  return nextLeaseExpiresAt;
}

export function assertHandleDetachable(
  installationId: InstallationId,
  handle: ModuleProgramRuntimeHandle
): void {
  if (handle.assertDetachable !== undefined) {
    try {
      handle.assertDetachable();
    } catch (error) {
      throw supervisorError(
        "detach-unsupported",
        error instanceof Error ? error.message : String(error),
        error
      );
    }
    return;
  }
  if (handle.detach === undefined) {
    throw supervisorError(
      "detach-unsupported",
      `Installation ${installationId} runtime handle does not support non-destructive detach`
    );
  }
}

export async function resolveActiveViewEndpoint(
  active: ActiveProgramRecord,
  nowMs: number
): Promise<{
  readonly origin: string;
  readonly generation: number;
  readonly headers?: Readonly<Record<string, string>>;
} | null> {
  if (active.handle.viewEndpoint !== undefined) {
    const resolved = await active.handle.viewEndpoint(nowMs);
    return {
      generation: active.runtime.generation,
      ...(resolved.headers === undefined ? {} : { headers: resolved.headers }),
      origin: resolved.origin,
    };
  }
  if (active.handle.programOrigin === undefined) {
    return null;
  }
  if (active.handle.programExpiresAt !== undefined) {
    const expiresAtMs = Date.parse(active.handle.programExpiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      throw new ModuleProgramRuntimeError(
        "port-unavailable",
        "Module Program endpoint binding has expired"
      );
    }
  }
  return {
    generation: active.runtime.generation,
    ...(active.handle.programHeaders === undefined
      ? {}
      : { headers: active.handle.programHeaders }),
    origin: active.handle.programOrigin,
  };
}

export async function fenceLostActiveProgram(
  active: ActiveProgramRecord
): Promise<void> {
  await active.session
    .close("Module lease ownership lost")
    .catch(() => undefined);
  if (active.handle.detach === undefined) {
    await active.handle.transport
      .close("Module lease ownership lost")
      .catch(() => undefined);
  } else {
    await active.handle
      .detach("Module lease ownership lost")
      .catch(() => undefined);
  }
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
