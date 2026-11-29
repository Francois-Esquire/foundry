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
    const ms = expiresAt;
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

type AttachStore = Pick<
  ModuleCommands,
  | "beginInstallationTransition"
  | "getGatewayContext"
  | "setInstallationLease"
  | "settleInstallationStatus"
>;

interface AttachClaim {
  readonly holder: string | null;
  readonly leaseExpiresAt: Timestamp | null;
  readonly observed: Installation;
  readonly written: boolean;
}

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
  const { containerId, installation, runtimeInstanceId, version } =
    await loadAttachTarget(input);
  input.signal.throwIfAborted();
  const claim = await claimAttachTarget(input, installation, runtimeInstanceId);

  let handle: ModuleProgramRuntimeHandle | undefined;
  let session: ModuleGatewaySession | undefined;
  try {
    input.signal.throwIfAborted();
    handle = await attachRuntime({
      containerId,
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
    return { handle, leaseExpiresAt: claim.leaseExpiresAt, runtime, session };
  } catch (error) {
    const cleanupFailures = await cleanupFailedAttach(input, claim, {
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
  readonly installationId: InstallationId;
  readonly now: Clock;
  readonly ownership: ResolvedModuleOwnership;
  readonly reason: string;
  readonly store: Pick<ModuleCommands, "settleInstallationStatus">;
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
  await input.store
    .settleInstallationStatus({
      expectedGeneration: active.runtime.generation,
      ...(input.ownership.holder === null
        ? {}
        : { expectedHolder: input.ownership.holder }),
      holder: null,
      installationId: input.installationId,
      leaseExpiresAt: null,
      now: input.now(),
      runtimeInstanceId: active.runtime.runtimeInstanceId,
      status: "detached",
    })
    .catch((error: unknown) => {
      failures.push(error);
    });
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

async function claimAttachTarget(
  input: {
    readonly installationId: InstallationId;
    readonly now: Clock;
    readonly ownership: ResolvedModuleOwnership;
    readonly store: AttachStore;
  },
  installation: Installation,
  runtimeInstanceId: RuntimeInstanceId
): Promise<AttachClaim> {
  const { holder } = input.ownership;
  const now = input.now();
  const leaseExpiresAt = leaseExpiryAt(input.ownership, now);
  const unchanged =
    installation.status === "active" &&
    installation.holder === holder &&
    installation.leaseExpiresAt === null &&
    leaseExpiresAt === null &&
    installation.runtimeInstanceId === runtimeInstanceId;
  if (unchanged) {
    return { holder, leaseExpiresAt, observed: installation, written: false };
  }
  const claim = {
    expectedGeneration: installation.generation,
    expectedHolder: installation.holder,
    expectedLeaseExpiresAt: installation.leaseExpiresAt,
    holder,
    installationId: installation.id,
    leaseExpiresAt,
    now,
    runtimeInstanceId,
  };
  try {
    await (installation.status === "detached"
      ? input.store.settleInstallationStatus({ ...claim, status: "active" })
      : input.store.setInstallationLease(claim));
  } catch (error) {
    throw supervisorError(
      "attach-failed",
      isOwnershipConflict(error)
        ? `Installation ${input.installationId} was claimed by another host before this attach`
        : `Could not claim Installation ${input.installationId} for attach: ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }
  return { holder, leaseExpiresAt, observed: installation, written: true };
}

async function restoreAttachClaim(
  input: { readonly now: Clock; readonly store: AttachStore },
  claim: AttachClaim
): Promise<void> {
  if (!claim.written) {
    return;
  }
  const { observed } = claim;
  const restore = {
    expectedGeneration: observed.generation,
    expectedHolder: claim.holder,
    expectedLeaseExpiresAt: claim.leaseExpiresAt,
    holder: observed.holder,
    installationId: observed.id,
    leaseExpiresAt: observed.leaseExpiresAt,
    now: input.now(),
    runtimeInstanceId: observed.runtimeInstanceId,
  };
  await (observed.status === "detached"
    ? input.store.settleInstallationStatus({ ...restore, status: "detached" })
    : input.store.setInstallationLease(restore));
}

async function restartAttachClaim(
  input: { readonly now: Clock; readonly store: AttachStore },
  claim: AttachClaim
): Promise<void> {
  await input.store.beginInstallationTransition({
    expectedGeneration: claim.observed.generation,
    expectedHolder: claim.holder,
    expectedLeaseExpiresAt: claim.leaseExpiresAt,
    holder: null,
    installationId: claim.observed.id,
    leaseExpiresAt: null,
    now: input.now(),
    runtimeInstanceId: null,
    status: "starting",
  });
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
    readonly store: AttachStore;
  },
  claim: AttachClaim,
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
  let released = closed.kind === "settled";
  const detach = handle === undefined ? undefined : detachOf(input, handle);
  if (handle !== undefined) {
    const before = failures.length;
    await attempt(
      () => (detach === undefined ? handle.stop(reason) : detach(reason)),
      failures
    );
    released &&= failures.length === before;
  }
  if (!released) {
    return failures;
  }
  await attempt(async () => {
    try {
      await (handle === undefined || detach !== undefined
        ? restoreAttachClaim(input, claim)
        : restartAttachClaim(input, claim));
    } catch (error) {
      if (!isOwnershipConflict(error)) {
        throw error;
      }
    }
  }, failures);
  return failures;
}

function detachOf(
  input: { readonly installationId: InstallationId },
  handle: ModuleProgramRuntimeHandle
): ((reason: string) => Promise<void>) | undefined {
  if (
    handle.detach === undefined ||
    !isHandleDetachable(input.installationId, handle)
  ) {
    return;
  }
  return (reason) => handle.detach?.(reason) ?? Promise.resolve();
}
