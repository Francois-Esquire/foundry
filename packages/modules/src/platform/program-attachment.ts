import type { ContentId } from "@foundry/artifacts";
import type { Clock, Timestamp } from "@foundry/lib/time";
import type { Installation, InstallationId, ModuleVersion } from "../domain";
import { ModuleStoreConflictError, ModuleStoreNotFoundError } from "../errors";
import type {
  ModuleGateway,
  ModuleGatewaySession,
  ModuleRuntimeIdentity,
} from "../gateway/types";
import type { ModuleCommands } from "../modules";
import type { InstallationIn } from "../records";
import type {
  ModuleProgramRuntimeAdapter,
  ModuleProgramRuntimeHandle,
} from "./contracts";
import type { ResolvedModuleOwnership } from "./ownership";
import { ModuleProgramRuntimeError } from "./program-runtime";
import {
  ModuleProgramSupervisorError,
  supervisorError,
} from "./program-supervisor-errors";
import { attempt, type TeardownObservation } from "./program-teardown";

export type SessionCloser = (
  session: Pick<ModuleGatewaySession, "close">,
  reason: string,
  failures: unknown[]
) => Promise<TeardownObservation>;

export interface ActiveProgramRecord {
  readonly handle: ModuleProgramRuntimeHandle;
  leaseExpiresAt: Timestamp | null;
  readonly runtime: ModuleRuntimeIdentity;
  readonly session: ModuleGatewaySession;
  stopRenewal?: () => void;
}

export function startHeldLeaseRenewal(input: {
  readonly generation: number;
  readonly installationId: InstallationId;
  readonly leaseExpiresAt: Timestamp | null;
  readonly now: Clock;
  readonly onLeaseLost: () => void;
  readonly onRenewed?: (leaseExpiresAt: Timestamp | null) => void;
  readonly ownership: ResolvedModuleOwnership;
  readonly store: Pick<ModuleCommands, "renewInstallationLease">;
}): () => void {
  const { ownership } = input;
  if (ownership.renewIntervalMs === undefined) {
    return () => undefined;
  }
  const { holder, renewIntervalMs } = ownership;
  let currentLeaseExpiresAt = input.leaseExpiresAt;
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
    input.onLeaseLost();
  };

  const isExpiredAt = (now: Timestamp): boolean => {
    const expiresAt = currentLeaseExpiresAt;
    if (expiresAt === null) {
      return false;
    }
    const ms = expiresAt;
    return Number.isNaN(ms) || ms <= now;
  };

  const armExpiryTimer = () => {
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
    const expiresAt = currentLeaseExpiresAt;
    if (stopped || expiresAt === null) {
      return;
    }
    const ms = expiresAt;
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
    const nextLeaseExpiresAt = ownership.leaseExpiry(nextNow);
    input.store
      .renewInstallationLease({
        expectedGeneration: input.generation,
        holder,
        installationId: input.installationId,
        leaseExpiresAt: nextLeaseExpiresAt,
        now: nextNow,
      })
      .then(
        () => {
          if (!stopped) {
            currentLeaseExpiresAt = nextLeaseExpiresAt;
            input.onRenewed?.(nextLeaseExpiresAt);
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

export function startLeaseRenewal(input: {
  readonly active: ActiveProgramRecord;
  readonly installationId: InstallationId;
  readonly now: Clock;
  readonly onLeaseLost: (active: ActiveProgramRecord) => void;
  readonly ownership: ResolvedModuleOwnership;
  readonly store: Pick<ModuleCommands, "renewInstallationLease">;
}): () => void {
  return startHeldLeaseRenewal({
    generation: input.active.runtime.generation,
    installationId: input.installationId,
    leaseExpiresAt: input.active.leaseExpiresAt,
    now: input.now,
    onLeaseLost: () => {
      input.onLeaseLost(input.active);
    },
    onRenewed: (leaseExpiresAt) => {
      input.active.leaseExpiresAt = leaseExpiresAt;
    },
    ownership: input.ownership,
    store: input.store,
  });
}

type AttachStore = Pick<
  ModuleCommands,
  | "attachInstallation"
  | "getGatewayContext"
  | "settleInstallation"
  | "stopInstallation"
>;

export async function attachLiveProgram(input: {
  readonly closeSession: SessionCloser;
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
  readonly store: AttachStore;
}): Promise<ActiveProgramRecord> {
  const attachRuntime = input.runtime.attach;
  if (attachRuntime === undefined) {
    throw supervisorError(
      "attach-failed",
      "Module Program runtime adapter does not support attach"
    );
  }
  const { installation, runtimeInstanceId, version } =
    await loadAttachTarget(input);
  input.signal.throwIfAborted();
  const claimed = await claimAttachTarget(input, installation);

  let handle: ModuleProgramRuntimeHandle | undefined;
  let session: ModuleGatewaySession | undefined;
  try {
    input.signal.throwIfAborted();
    handle = await attachRuntime({
      containerId: installation.containerId ?? runtimeInstanceId,
      generation: installation.generation,
      installationId: installation.id,
      runtimeInstanceId,
      signal: input.signal,
      version,
    });
    input.signal.throwIfAborted();
    if (handle.runtimeInstanceId !== runtimeInstanceId) {
      throw supervisorError(
        "attach-failed",
        `Installation ${input.installationId} attached runtime instance ${handle.runtimeInstanceId}, not ${runtimeInstanceId}`
      );
    }
    const runtime: ModuleRuntimeIdentity = Object.freeze({
      contentId: version.contentId,
      generation: installation.generation,
      installationId: installation.id,
      runtimeInstanceId,
    });
    session = await input.gateway.connect({
      capabilities: version.manifest.capabilities,
      runtime,
      transport: handle.transport,
    });
    input.signal.throwIfAborted();
    return {
      handle,
      leaseExpiresAt: claimed.leaseExpiresAt,
      runtime,
      session,
    };
  } catch (error) {
    const cleanupFailures = await cleanupFailedAttach(input, claimed, {
      handle,
      session,
    });
    const failure =
      error instanceof ModuleProgramSupervisorError
        ? error
        : supervisorError(
            "attach-failed",
            `Could not attach to Installation ${input.installationId}: ${error instanceof Error ? error.message : String(error)}`,
            error
          );
    if (cleanupFailures.length === 0) {
      throw failure;
    }
    throw supervisorError(
      failure.code,
      failure.message,
      new AggregateError(
        [error, ...cleanupFailures],
        "Module attach and cleanup failed",
        { cause: error }
      )
    );
  }
}

export async function detachLiveProgram(input: {
  readonly active: ActiveProgramRecord;
  readonly holder: string;
  readonly installationId: InstallationId;
  readonly now: Clock;
  readonly reason: string;
  readonly store: Pick<ModuleCommands, "settleInstallation">;
}): Promise<void> {
  const { active } = input;
  assertHandleDetachable(input.installationId, active.handle);
  active.stopRenewal?.();
  const failures: unknown[] = [];
  await attempt(async () => {
    await input.store.settleInstallation({
      expectedGeneration: active.runtime.generation,
      holder: input.holder,
      installationId: input.installationId,
      now: input.now(),
      to: "detached",
    });
  }, failures);
  await attempt(() => active.session.close(input.reason), failures);
  await attempt(
    () => active.handle.detach?.(input.reason) ?? Promise.resolve(),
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
  if (installation.status !== "active" && installation.status !== "detached") {
    throw supervisorError(
      "attach-failed",
      `Installation ${input.installationId} is ${installation.status} and cannot be attached`
    );
  }
  if (
    installation.status === "active" &&
    installation.holder !== input.ownership.holder &&
    !(await input.ownership.isOwnerDead(installation, input.now()))
  ) {
    throw supervisorError(
      "attach-failed",
      `Installation ${input.installationId} is currently held by ${installation.holder}`
    );
  }
  const version = await input.loadVersion(installation, installation.contentId);
  return {
    installation,
    runtimeInstanceId: installation.runtimeInstanceId,
    version,
  };
}

async function claimAttachTarget(
  input: {
    readonly installationId: InstallationId;
    readonly now: Clock;
    readonly ownership: ResolvedModuleOwnership;
    readonly store: AttachStore;
  },
  installation: InstallationIn<"active" | "detached">
): Promise<Installation> {
  const now = input.now();
  try {
    return await input.store.attachInstallation({
      expectedGeneration: installation.generation,
      expectedHolder: installation.holder,
      expectedLeaseExpiresAt: installation.leaseExpiresAt,
      holder: input.ownership.holder,
      installationId: installation.id,
      leaseExpiresAt: input.ownership.leaseExpiry(now),
      now,
      runtimeInstanceId: installation.runtimeInstanceId,
    });
  } catch (error) {
    throw supervisorError(
      "attach-failed",
      isOwnershipConflict(error)
        ? `Installation ${input.installationId} was claimed by another host before this attach`
        : `Could not claim Installation ${input.installationId} for attach: ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }
}

function isHandleDetachable(
  installationId: InstallationId,
  handle: ModuleProgramRuntimeHandle
): boolean {
  try {
    assertHandleDetachable(installationId, handle);
    return true;
  } catch {
    return false;
  }
}

function isOwnershipConflict(error: unknown): boolean {
  return (
    error instanceof ModuleStoreConflictError ||
    error instanceof ModuleStoreNotFoundError
  );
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
  input: {
    readonly closeSession: SessionCloser;
    readonly installationId: InstallationId;
    readonly now: Clock;
    readonly ownership: ResolvedModuleOwnership;
    readonly store: AttachStore;
  },
  claimed: Installation,
  live: {
    readonly handle: ModuleProgramRuntimeHandle | undefined;
    readonly session: ModuleGatewaySession | undefined;
  }
): Promise<unknown[]> {
  const reason = "Program attach failed";
  const failures: unknown[] = [];
  const { handle, session } = live;
  const closed =
    session === undefined
      ? { kind: "settled" }
      : await input.closeSession(session, reason, failures);
  const keepsRunning =
    handle === undefined || isHandleDetachable(input.installationId, handle);
  const before = failures.length;
  if (handle !== undefined) {
    await attempt(
      () =>
        keepsRunning
          ? (handle.detach?.(reason) ?? Promise.resolve())
          : handle.stop(reason),
      failures
    );
  }
  if (closed.kind !== "settled" || failures.length > before) {
    return failures;
  }
  const held = {
    expectedGeneration: claimed.generation,
    holder: input.ownership.holder,
    installationId: claimed.id,
  };
  await attempt(async () => {
    try {
      if (keepsRunning) {
        await input.store.settleInstallation({
          ...held,
          now: input.now(),
          to: "detached",
        });
        return;
      }
      const stopping = await input.store.stopInstallation({
        ...held,
        by: "release",
        leaseExpiresAt: input.ownership.leaseExpiry(input.now()),
        now: input.now(),
      });
      await input.store.settleInstallation({
        ...held,
        expectedGeneration: stopping.generation,
        now: input.now(),
        to: "stopped",
      });
    } catch (error) {
      if (!isOwnershipConflict(error)) {
        throw error;
      }
    }
  }, failures);
  return failures;
}
