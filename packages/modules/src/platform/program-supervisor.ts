import type { ContentId } from "@foundry/artifacts";
import { withAbort } from "@foundry/lib/abort";
import { KeyedQueue } from "@foundry/lib/keyed-queue";
import type { Timestamp } from "@foundry/lib/time";
import { type Clock, systemClock } from "@foundry/lib/time";
import { createBackgroundTasks, type WaitUntil } from "../background-tasks";
import type { Installation, InstallationId, ModuleVersion } from "../domain";
import { ModuleStoreConflictError, ModuleStoreNotFoundError } from "../errors";
import { DEFAULT_MODULE_GATEWAY_CLOSE_TIMEOUT_MS } from "../gateway/module-gateway";
import type {
  ModuleGateway,
  ModuleGatewayClose,
  ModuleGatewaySession,
  ModuleRuntimeIdentity,
} from "../gateway/types";
import type { ModuleCommands } from "../modules";
import type { ModuleVersions } from "../version";
import {
  type ModulePlatformRuntimeSupport,
  resolveActivationLifetime,
  validateModuleActivation,
} from "./activation";
import { ModuleRuntimeCleanupError } from "./container-cleanup";
import type {
  ModuleProgramLaunch,
  ModuleProgramRuntimeAdapter,
  ModuleProgramRuntimeHandle,
  ModuleProgramSupervisor,
} from "./contracts";
import type { ModuleInstallationFiles } from "./files";
import {
  canClaimInstallationLease,
  isUnownedInstallation,
  leaseExpiryAt,
  type ModuleOwnershipPolicy,
  type ResolvedModuleOwnership,
  resolveModuleOwnership,
} from "./ownership";
import {
  type ActiveProgramRecord,
  assertHandleDetachable,
  attachLiveProgram,
  detachLiveProgram,
  fenceLostActiveProgram,
  resolveActiveViewEndpoint,
  startLeaseRenewal,
} from "./program-attachment";
import {
  ModuleProgramSupervisorError,
  startupFailureMessage,
  supervisorError,
} from "./program-supervisor-errors";
import {
  observeTeardown,
  ProgramTeardownTracker,
  settledTransitionNotifier,
} from "./program-teardown";

// biome-ignore lint/performance/noBarrelFile: Preserve the supervisor's existing public error import path while the error model lives in its own module.
export {
  ModuleProgramSupervisorError,
  type ModuleProgramSupervisorErrorCode,
} from "./program-supervisor-errors";

export interface CreateModuleProgramSupervisorOptions {
  readonly files: ModuleInstallationFiles;
  readonly gateway: ModuleGateway;
  readonly now?: Clock;
  readonly onSettledTransition?: (installationId: InstallationId) => void;
  readonly ownership?: ModuleOwnershipPolicy;
  readonly removeContainer: (containerId: string) => Promise<void>;
  readonly runtime: ModuleProgramRuntimeAdapter;
  readonly runtimeSupport?: ModulePlatformRuntimeSupport;
  readonly stopRetainedContainer: (containerId: string) => Promise<void>;
  readonly store: ModuleCommands;
  readonly teardownObservationMs?: number;
  readonly versions: Pick<ModuleVersions, "get">;
  readonly waitUntil?: WaitUntil;
}

export function createModuleProgramSupervisor(
  options: CreateModuleProgramSupervisorOptions
): ModuleProgramSupervisor {
  return new DefaultModuleProgramSupervisor(options);
}

const CLOSED_CLAIM_ATTEMPTS = 3;

class DefaultModuleProgramSupervisor implements ModuleProgramSupervisor {
  readonly #active = new Map<InstallationId, ActiveProgramRecord>();
  readonly #detaching = new Map<InstallationId, Promise<void>>();
  readonly #observationMs: number;
  readonly #teardowns: ProgramTeardownTracker;
  readonly #turns = new KeyedQueue<InstallationId>();
  readonly #closing = new AbortController();
  readonly #background;
  readonly #ownership: ResolvedModuleOwnership;
  readonly #now: Clock;
  readonly #notifySettled: (installationId: InstallationId) => void;
  private readonly options: CreateModuleProgramSupervisorOptions;

  constructor(options: CreateModuleProgramSupervisorOptions) {
    this.options = options;
    this.#ownership = resolveModuleOwnership(options.ownership);
    this.#background = createBackgroundTasks(options.waitUntil);
    this.#now = options.now ?? systemClock;
    this.#notifySettled = settledTransitionNotifier(
      options.onSettledTransition
    );
    this.#observationMs =
      options.teardownObservationMs ?? DEFAULT_MODULE_GATEWAY_CLOSE_TIMEOUT_MS;
    this.#teardowns = new ProgramTeardownTracker({
      background: this.#background,
      files: options.files,
      observationMs: this.#observationMs,
      stopRetainedContainer: options.stopRetainedContainer,
      store: options.store,
    });
  }

  start(input: StartInput): Promise<ModuleRuntimeIdentity> {
    return this.#turns.run(input.installationId, () => {
      this.#assertOpen();
      return this.#start({
        ...input,
        signal: this.#turnSignal(input.signal),
      });
    });
  }

  attach(
    input: Parameters<ModuleProgramSupervisor["attach"]>[0]
  ): Promise<ModuleRuntimeIdentity> {
    return this.#turns.run(input.installationId, async () => {
      this.#assertOpen();
      const signal = this.#turnSignal(input.signal);
      signal.throwIfAborted();
      const current = this.#active.get(input.installationId);
      if (current !== undefined) {
        if (
          input.expectedGeneration !== undefined &&
          current.runtime.generation !== input.expectedGeneration
        ) {
          throw supervisorError(
            "stale-generation",
            `Runtime Instance generation is ${current.runtime.generation}, not ${input.expectedGeneration}`
          );
        }
        return current.runtime;
      }
      this.#assertNoPendingCleanup(input.installationId);
      const active = await attachLiveProgram({
        closeSession: (session, reason, failures) =>
          this.#teardowns.boundedClose(session, reason, failures),
        ...(input.expectedGeneration === undefined
          ? {}
          : { expectedGeneration: input.expectedGeneration }),
        gateway: this.options.gateway,
        installationId: input.installationId,
        loadVersion: (installation, contentId) =>
          this.#version(installation, contentId),
        now: this.#now,
        ownership: this.#ownership,
        runtime: this.options.runtime,
        signal,
        store: this.options.store,
      });
      this.#activateLocal(input.installationId, active);
      return active.runtime;
    });
  }

  detach(
    input: Parameters<ModuleProgramSupervisor["detach"]>[0]
  ): Promise<void> {
    return this.#turns.run(input.installationId, async () => {
      const active = this.#active.get(input.installationId);
      if (active === undefined) {
        return;
      }
      if (
        input.expectedGeneration !== undefined &&
        active.runtime.generation !== input.expectedGeneration
      ) {
        throw supervisorError(
          "stale-generation",
          `Runtime Instance generation is ${active.runtime.generation}, not ${input.expectedGeneration}`
        );
      }
      assertHandleDetachable(input.installationId, active.handle);
      this.#active.delete(input.installationId);
      const detaching = detachLiveProgram({
        active,
        installationId: input.installationId,
        now: this.#now,
        ownership: this.#ownership,
        reason: input.reason,
        store: this.options.store,
      });
      const observed = await observeTeardown(detaching, this.#observationMs);
      if (observed.kind === "settled") {
        return;
      }
      if (observed.kind === "failed") {
        throw observed.error;
      }
      this.#detaching.set(input.installationId, detaching);
      this.#background.track(
        detaching.finally(() => {
          if (this.#detaching.get(input.installationId) === detaching) {
            this.#detaching.delete(input.installationId);
          }
        })
      );
      throw supervisorError(
        "cleanup-pending",
        `Installation ${input.installationId} detach is still pending`
      );
    });
  }

  activate(
    input: Parameters<ModuleProgramSupervisor["activate"]>[0]
  ): ReturnType<ModuleProgramSupervisor["activate"]> {
    return this.#turns.run(input.installation.id, async () => {
      this.#assertOpen();
      const signal = this.#turnSignal(input.signal);
      signal.throwIfAborted();
      const preflight = await withAbort(
        validateModuleActivation(input, {
          providers: input.providers,
          ...(this.options.runtimeSupport === undefined
            ? {}
            : { runtime: this.options.runtimeSupport }),
          store: this.options.store,
        }),
        signal
      );
      const effectiveLifetime = resolveActivationLifetime(
        input.launch,
        input.settings.sandbox
      );
      const launch: ModuleProgramLaunch =
        effectiveLifetime === undefined
          ? input.launch
          : { ...input.launch, lifetime: effectiveLifetime };
      const runtime = await this.#start({
        expectedGeneration: input.installation.generation,
        installationId: input.installation.id,
        launch,
        signal,
        ...(input.mode === undefined ? {} : { mode: input.mode }),
      });
      return { preflight, runtime };
    });
  }

  stop(request: {
    readonly installationId: InstallationId;
    readonly expectedGeneration?: number;
    readonly expectedHolder?: string | null;
    readonly expectedLeaseExpiresAt?: Timestamp | null;
    readonly reason: string;
  }): Promise<void> {
    return this.#turns.run(request.installationId, async () => {
      const current =
        request.expectedGeneration === undefined
          ? await this.options.store.getGatewayContext(request.installationId)
          : undefined;
      const expectedGeneration =
        request.expectedGeneration ?? current?.installation.generation;
      if (expectedGeneration === undefined) {
        return;
      }
      const input = { ...request, expectedGeneration };
      const installation = await this.#installationAt(
        input.installationId,
        input.expectedGeneration
      );
      if (
        installation.status === "disabled" &&
        !this.#teardowns.has(input.installationId)
      ) {
        return;
      }
      const active = this.#active.get(input.installationId);
      if (
        active !== undefined &&
        active.runtime.generation !== input.expectedGeneration
      ) {
        throw supervisorError(
          "stale-generation",
          `Runtime Instance generation is ${active.runtime.generation}, not ${input.expectedGeneration}`
        );
      }
      const stopping = await this.options.store.beginInstallationTransition({
        expectedGeneration: input.expectedGeneration,
        ...(input.expectedHolder === undefined
          ? {}
          : { expectedHolder: input.expectedHolder }),
        ...(input.expectedLeaseExpiresAt === undefined
          ? {}
          : { expectedLeaseExpiresAt: input.expectedLeaseExpiresAt }),
        installationId: input.installationId,
        now: this.#now(),
        status: "stopping",
      });
      const observed = await this.#teardowns.observe(
        input.installationId,
        this.#beginTeardown(
          input.installationId,
          stopping.generation,
          active,
          input.reason
        ),
        {
          settled: (generation) =>
            this.#settle(input.installationId, generation, "disabled"),
        }
      );
      if (observed.kind === "settled") {
        await this.#settle(
          input.installationId,
          stopping.generation,
          "disabled"
        );
        return;
      }
      if (observed.kind === "pending") {
        throw supervisorError(
          "cleanup-pending",
          `Installation ${input.installationId} cleanup is still pending`
        );
      }
      await this.#settle(input.installationId, stopping.generation, "failed");
      throw observed.error;
    });
  }

  failStart(
    input: Parameters<ModuleProgramSupervisor["failStart"]>[0]
  ): Promise<void> {
    return this.#turns.run(input.installationId, async () => {
      this.#assertOpen();
      const { installationId, expectedGeneration } = input;
      if (!(await this.#startingAt(installationId, expectedGeneration))) {
        return;
      }
      if (this.#active.has(installationId)) {
        throw supervisorError(
          "already-active",
          `Installation ${installationId} already has another Runtime Instance`
        );
      }
      const claimed = await this.#claimAbandonedStart(input);
      const observed = await this.#teardowns.observe(
        installationId,
        this.#beginTeardown(
          installationId,
          claimed.generation,
          undefined,
          "Automatic start abandoned"
        ),
        {
          failed: (generation) =>
            this.#endAbandonedStart(installationId, generation, false),
          settled: (generation) =>
            this.#endAbandonedStart(installationId, generation, true),
        }
      );
      if (observed.kind !== "pending") {
        await this.#endAbandonedStart(
          installationId,
          claimed.generation,
          observed.kind === "settled"
        );
      }
      if (observed.kind !== "settled") {
        throw supervisorError(
          observed.kind === "pending" ? "cleanup-pending" : "teardown-failed",
          `Installation ${installationId} cleanup is incomplete`,
          observed.kind === "failed" ? observed.error : undefined
        );
      }
    });
  }

  release(input: {
    readonly installationId: InstallationId;
    readonly expectedGeneration: number;
    readonly reason: string;
  }): Promise<void> {
    return this.#turns.run(input.installationId, async () => {
      await this.#release(input, true);
    });
  }

  async #release(
    input: {
      readonly installationId: InstallationId;
      readonly expectedGeneration: number;
      readonly reason: string;
    },
    handBack = false
  ): Promise<number> {
    await this.#installationAt(input.installationId, input.expectedGeneration);
    const active = this.#active.get(input.installationId);
    if (active === undefined && !this.#teardowns.has(input.installationId)) {
      return input.expectedGeneration;
    }
    if (
      active !== undefined &&
      active.runtime.generation !== input.expectedGeneration
    ) {
      throw supervisorError(
        "stale-generation",
        `Runtime Instance generation is ${active.runtime.generation}, not ${input.expectedGeneration}`
      );
    }
    const generation = await this.#claimRelease(input, active);
    if (generation === null) {
      return input.expectedGeneration;
    }
    const observed = await this.#teardowns.observe(
      input.installationId,
      this.#beginTeardown(
        input.installationId,
        generation,
        active,
        input.reason
      ),
      handBack
        ? {
            settled: (settledGeneration) =>
              this.#releaseOwnership(input.installationId, settledGeneration),
          }
        : {}
    );
    if (observed.kind === "settled") {
      if (handBack) {
        await this.#releaseOwnership(input.installationId, generation);
      }
      return generation;
    }
    if (observed.kind === "pending") {
      throw supervisorError(
        "cleanup-pending",
        `Installation ${input.installationId} cleanup is still pending`
      );
    }
    throw observed.error;
  }

  selectVersion(
    input: Parameters<ModuleProgramSupervisor["selectVersion"]>[0]
  ): Promise<Installation> {
    return this.#turns.run(input.installationId, async () => {
      this.#assertOpen();
      const installation = await this.#installationAt(
        input.installationId,
        input.expectedGeneration
      );
      if (
        installation.status !== "disabled" &&
        installation.status !== "failed"
      ) {
        throw supervisorError(
          "already-active",
          "Stop the Installation before selecting a version"
        );
      }
      const signal = this.#turnSignal(input.signal);
      signal.throwIfAborted();
      const version = input.selection
        ? await this.#version(installation, input.contentId)
        : undefined;
      const select = async () => {
        signal.throwIfAborted();
        await this.#release({ ...input, reason: "Selecting Module version" });
        if (installation.containerId !== null) {
          await this.options.stopRetainedContainer(installation.containerId);
        }
        signal.throwIfAborted();
        const generation = await this.#selectProposedVersion(input);
        const selected = await this.#installationAt(
          input.installationId,
          generation
        );
        this.#notifySettled(input.installationId);
        return selected;
      };
      if (!(input.selection && version)) {
        return select();
      }
      const { access, checkouts } = input.selection;
      const record = async () => {
        const requests = await withAbort(
          access.requests({ installation, version }),
          signal
        );
        signal.throwIfAborted();
        await access.carryOver({
          expectedGeneration: installation.generation,
          installationId: installation.id,
          requests,
        });
        return select();
      };
      return checkouts?.select
        ? checkouts.select(version, record, signal)
        : record();
    });
  }

  delete(input: {
    readonly installationId: InstallationId;
    readonly expectedGeneration: number;
  }): Promise<void> {
    return this.#turns.run(input.installationId, async () => {
      this.#assertOpen();
      await this.#installationAt(
        input.installationId,
        input.expectedGeneration
      );
      const released = await this.#release({
        ...input,
        reason: "Deleting Module Installation",
      });
      let installation = await this.#installationAt(
        input.installationId,
        released
      );
      if (
        installation.status !== "disabled" &&
        installation.status !== "failed"
      ) {
        installation = await this.options.store.beginInstallationTransition({
          expectedGeneration: released,
          installationId: input.installationId,
          now: this.#now(),
          status: "stopping",
        });
        await this.#settle(
          input.installationId,
          installation.generation,
          "disabled"
        );
      }
      if (installation.containerId !== null) {
        await this.options.removeContainer(installation.containerId);
      }
      await this.options.files.delete(input.installationId);
      await this.options.store.deleteInstallation({
        expectedGeneration: installation.generation,
        installationId: input.installationId,
      });
      this.#notifySettled(input.installationId);
    });
  }

  active(
    installationId: InstallationId
  ): Promise<ModuleRuntimeIdentity | null> {
    const active = this.#active.get(installationId);
    return Promise.resolve(active?.runtime ?? null);
  }

  viewEndpoint(input: { readonly installationId: InstallationId }): Promise<{
    readonly origin: string;
    readonly generation: number;
    readonly headers?: Readonly<Record<string, string>>;
  } | null> {
    const active = this.#active.get(input.installationId);
    if (active === undefined) {
      return Promise.resolve(null);
    }
    return resolveActiveViewEndpoint(active, this.#now());
  }

  async shutdown(reason: string): Promise<void> {
    this.#closing.abort(new Error(reason));
    for (const active of this.#active.values()) {
      active.stopRenewal?.();
    }
    await this.#turns.idle();
    const failures: unknown[] = [];
    for (const [installationId, teardown] of this.#teardowns.entries()) {
      await this.release({
        expectedGeneration: teardown.generation,
        installationId,
        reason,
      }).catch((error: unknown) => failures.push(error));
    }
    for (const [installationId, active] of [...this.#active]) {
      await this.release({
        expectedGeneration: active.runtime.generation,
        installationId,
        reason,
      }).catch((error: unknown) => {
        failures.push(error);
      });
    }
    await observeTeardown(this.#background.drain(), this.#observationMs);
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, "Module Program shutdown failed");
    }
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Start is one ordered transaction across Store, files, runtime, and Gateway; its failure path must see exactly which resources came up.
  async #start(input: StartInput): Promise<ModuleRuntimeIdentity> {
    input.signal?.throwIfAborted();
    const current = this.#active.get(input.installationId);
    if (current !== undefined) {
      if (
        current.runtime.generation === input.expectedGeneration + 1 &&
        (input.contentId === undefined ||
          input.contentId === current.runtime.contentId)
      ) {
        return current.runtime;
      }
      throw supervisorError(
        "already-active",
        `Installation ${input.installationId} already has another Runtime Instance`
      );
    }
    this.#assertNoPendingCleanup(input.installationId);

    const installation = await this.#installationAt(
      input.installationId,
      input.expectedGeneration
    );
    const startTime = this.#now();
    if (
      !canClaimInstallationLease(
        installation,
        this.#ownership.holder,
        startTime
      )
    ) {
      throw supervisorError(
        "already-active",
        `Installation ${input.installationId} is owned by active holder ${installation.holder ?? "unknown"}`
      );
    }
    const baseGeneration = await this.#selectProposedVersion(input);
    const startLeaseExpiry = leaseExpiryAt(this.#ownership, startTime);
    const activating = await this.options.store.beginInstallationTransition({
      expectedGeneration: baseGeneration,
      expectedHolder: installation.holder,
      expectedLeaseExpiresAt: installation.leaseExpiresAt,
      ...(this.#ownership.holder === null
        ? {}
        : { holder: this.#ownership.holder }),
      installationId: input.installationId,
      ...(startLeaseExpiry === null
        ? {}
        : { leaseExpiresAt: startLeaseExpiry }),
      now: startTime,
      resetStartAttempts: input.mode !== "automatic",
      status: "starting",
    });

    let handle: ModuleProgramRuntimeHandle | undefined;
    let session: ModuleGatewaySession | undefined;
    try {
      if (installation.containerId !== null) {
        await this.options.stopRetainedContainer(installation.containerId);
      }
      const version = await this.#loadSelection(
        input.installationId,
        activating.generation
      );
      input.signal?.throwIfAborted();
      const files = await this.options.files.prepare({
        installationId: input.installationId,
        persistence: input.launch.files,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      await this.options.files.restoreBackup(input.installationId);
      handle = await this.options.runtime.start({
        files,
        generation: activating.generation,
        installationId: input.installationId,
        launch: input.launch,
        version,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      input.signal?.throwIfAborted();
      const runtime: ModuleRuntimeIdentity = Object.freeze({
        contentId: version.contentId,
        generation: activating.generation,
        installationId: input.installationId,
        runtimeInstanceId: handle.runtimeInstanceId,
      });
      session = await this.options.gateway.connect({
        capabilities: version.manifest.capabilities,
        runtime,
        transport: handle.transport,
      });
      await this.#loadSelection(input.installationId, activating.generation);
      input.signal?.throwIfAborted();
      await this.options.files.discardBackup(input.installationId);
      const activeTime = this.#now();
      const activeLeaseExpiry = leaseExpiryAt(this.#ownership, activeTime);
      await this.options.store.settleInstallationStatus({
        expectedGeneration: activating.generation,
        ...(this.#ownership.holder === null
          ? {}
          : { expectedHolder: this.#ownership.holder }),
        ...(startLeaseExpiry === null
          ? {}
          : { expectedLeaseExpiresAt: startLeaseExpiry }),
        ...(this.#ownership.holder === null
          ? {}
          : { holder: this.#ownership.holder }),
        installationId: input.installationId,
        ...(activeLeaseExpiry === null
          ? {}
          : { leaseExpiresAt: activeLeaseExpiry }),
        now: activeTime,
        runtimeInstanceId: handle.runtimeInstanceId,
        status: "active",
      });
      const active: ActiveProgramRecord = {
        handle,
        leaseExpiresAt: activeLeaseExpiry,
        runtime,
        session,
      };
      this.#activateLocal(input.installationId, active);
      this.#notifySettled(input.installationId);
      return runtime;
    } catch (error) {
      let runtimeCleanup =
        error instanceof ModuleRuntimeCleanupError ? error.cleanup : undefined;
      const cleanup = this.#teardowns.record(
        input.installationId,
        activating.generation,
        // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: A retryable cleanup clears each released resource from the enclosing start's state, so a retry repeats only what is still live.
        async () => {
          const failures: unknown[] = [];
          if (session !== undefined) {
            try {
              await session.close("Program startup failed");
              session = undefined;
            } catch (cleanupError) {
              failures.push(cleanupError);
            }
          }
          if (handle !== undefined) {
            try {
              await handle.stop("Program startup failed");
              handle = undefined;
            } catch (cleanupError) {
              failures.push(cleanupError);
            }
          }
          if (runtimeCleanup !== undefined) {
            try {
              await runtimeCleanup();
              runtimeCleanup = undefined;
            } catch (cleanupError) {
              failures.push(cleanupError);
            }
          }
          if (failures.length) {
            throw new AggregateError(
              failures,
              "Module startup resources remain live"
            );
          }
          await this.options.files.restoreBackup(input.installationId);
          await this.options.files.release(input.installationId);
        }
      );
      const observed = await this.#teardowns.observe(
        input.installationId,
        cleanup,
        {
          failed: (generation) =>
            this.#endFailedStart(input.installationId, generation, false),
          settled: (generation) =>
            this.#endFailedStart(input.installationId, generation, true),
        }
      );
      if (observed.kind !== "pending") {
        await this.#endFailedStart(
          input.installationId,
          activating.generation,
          observed.kind === "settled"
        );
      }
      if (observed.kind !== "settled") {
        throw supervisorError(
          observed.kind === "pending" ? "cleanup-pending" : "teardown-failed",
          `Installation ${input.installationId} startup cleanup is incomplete`,
          new AggregateError(
            [error, ...(observed.kind === "failed" ? [observed.error] : [])],
            "Module startup and cleanup failed",
            { cause: error }
          )
        );
      }
      if (error instanceof ModuleProgramSupervisorError) {
        throw error;
      }
      throw supervisorError(
        "startup-failed",
        startupFailureMessage(input.installationId, error),
        error
      );
    }
  }

  #activateLocal(
    installationId: InstallationId,
    active: ActiveProgramRecord
  ): void {
    active.stopRenewal = startLeaseRenewal({
      active,
      installationId,
      now: this.#now,
      onLeaseLost: (lost) => {
        this.#fenceLostLease(installationId, lost);
      },
      ownership: this.#ownership,
      store: this.options.store,
    });
    this.#active.set(installationId, active);
    this.#observeUnexpectedClose(installationId, active);
  }

  async #claimRelease(
    input: {
      readonly installationId: InstallationId;
      readonly expectedGeneration: number;
    },
    active: ActiveProgramRecord | undefined
  ): Promise<number | null> {
    if (active === undefined) {
      return input.expectedGeneration;
    }
    let claimed: Installation | null;
    try {
      claimed = await this.#claimOwnedTeardown(
        input.installationId,
        active,
        "starting"
      );
    } catch (error) {
      this.#fenceLostLease(input.installationId, active);
      throw error;
    }
    if (claimed === null) {
      this.#fenceLostLease(input.installationId, active);
      return null;
    }
    return claimed.generation;
  }

  #assertNoPendingCleanup(installationId: InstallationId): void {
    if (
      this.#teardowns.has(installationId) ||
      this.#detaching.has(installationId)
    ) {
      throw supervisorError(
        "cleanup-pending",
        `Installation ${installationId} cleanup is still pending`
      );
    }
  }

  async #claimOwnedTeardown(
    installationId: InstallationId,
    active: ActiveProgramRecord,
    status: "starting" | "stopping"
  ): Promise<Installation | null> {
    active.stopRenewal?.();
    const { holder, ttlMs } = this.#ownership;
    const claim = (leaseExpiresAt: Installation["leaseExpiresAt"]) =>
      this.options.store.beginInstallationTransition({
        expectedGeneration: active.runtime.generation,
        ...(holder === null ? {} : { expectedHolder: holder }),
        ...(ttlMs === undefined
          ? {}
          : { expectedLeaseExpiresAt: leaseExpiresAt }),
        installationId,
        now: this.#now(),
        status,
      });
    try {
      return await claim(active.leaseExpiresAt);
    } catch (error) {
      if (!isOwnershipConflict(error)) {
        throw error;
      }
    }
    const current = (await this.options.store.getGatewayContext(installationId))
      ?.installation;
    if (
      current === undefined ||
      current.generation !== active.runtime.generation ||
      (holder !== null && current.holder !== holder) ||
      (current.leaseExpiresAt !== null && current.leaseExpiresAt <= this.#now())
    ) {
      return null;
    }
    try {
      return await claim(current.leaseExpiresAt);
    } catch (error) {
      if (isOwnershipConflict(error)) {
        return null;
      }
      throw error;
    }
  }

  #fenceLostLease(
    installationId: InstallationId,
    active: ActiveProgramRecord
  ): void {
    if (this.#active.get(installationId) !== active) {
      return;
    }
    this.#active.delete(installationId);
    active.stopRenewal?.();
    this.#background.track(fenceLostActiveProgram(active));
  }

  async #selectProposedVersion(input: {
    readonly installationId: InstallationId;
    readonly expectedGeneration: number;
    readonly contentId?: ContentId;
  }): Promise<number> {
    if (input.contentId === undefined) {
      return input.expectedGeneration;
    }
    const installation = await this.#installationAt(
      input.installationId,
      input.expectedGeneration
    );
    if (installation.contentId === input.contentId) {
      return input.expectedGeneration;
    }
    const version = await this.#version(installation, input.contentId);
    await this.options.files.backup(input.installationId);
    const selected = await this.options.store.selectInstallationVersion({
      expectedGeneration: input.expectedGeneration,
      installationId: input.installationId,
      now: this.#now(),
      version,
    });
    return selected.generation;
  }

  async #version(
    installation: Installation,
    contentId: ContentId
  ): Promise<ModuleVersion> {
    let version: ModuleVersion | null;
    try {
      version = await this.options.versions.get({
        contentId,
        moduleId: installation.moduleId,
      });
    } catch (error) {
      throw supervisorError(
        "version-not-found",
        `Content ${contentId} is not a version of Module ${installation.moduleId}`,
        error
      );
    }
    if (version === null) {
      throw supervisorError(
        "version-not-found",
        `Selected Content ${contentId} was not found`
      );
    }
    return version;
  }

  async #loadSelection(
    installationId: InstallationId,
    expectedGeneration: number
  ): Promise<ModuleVersion> {
    const installation = await this.#installationAt(
      installationId,
      expectedGeneration
    );
    return this.#version(installation, installation.contentId);
  }

  #assertOpen(): void {
    if (this.#closing.signal.aborted) {
      throw supervisorError(
        "shutting-down",
        "Module Programs are shutting down"
      );
    }
  }

  #turnSignal(signal: AbortSignal | undefined): AbortSignal {
    return signal === undefined
      ? this.#closing.signal
      : AbortSignal.any([signal, this.#closing.signal]);
  }

  async #installationAt(
    installationId: InstallationId,
    expectedGeneration: number
  ): Promise<Installation> {
    const context = await this.options.store.getGatewayContext(installationId);
    if (context === null) {
      throw supervisorError(
        "installation-not-found",
        `Installation ${installationId} was not found`
      );
    }
    if (context.installation.generation !== expectedGeneration) {
      throw supervisorError(
        "stale-generation",
        `Installation generation is ${context.installation.generation}, not ${expectedGeneration}`
      );
    }
    return context.installation;
  }

  async #startingAt(
    installationId: InstallationId,
    generation: number,
    registry: Pick<ModuleCommands, "getGatewayContext"> = this.options.store
  ): Promise<boolean> {
    const context = await registry.getGatewayContext(installationId);
    return (
      context?.installation.generation === generation &&
      context.installation.status === "starting"
    );
  }

  async #settle(
    installationId: InstallationId,
    expectedGeneration: number,
    status: "active" | "disabled" | "failed"
  ): Promise<Installation> {
    const settled = await this.options.store.settleInstallationStatus({
      expectedGeneration,
      installationId,
      now: this.#now(),
      status,
    });
    this.#notifySettled(installationId);
    return settled;
  }

  #observeUnexpectedClose(
    installationId: InstallationId,
    active: ActiveProgramRecord
  ): void {
    active.session.closed
      .then((close) => {
        if (this.#active.get(installationId) !== active) {
          return;
        }
        return this.#background.track(
          this.#turns.run(installationId, () =>
            this.#failUnexpectedlyClosed(installationId, active, close)
          )
        );
      })
      .catch(() => undefined);
  }

  async #failUnexpectedlyClosed(
    installationId: InstallationId,
    active: ActiveProgramRecord,
    close: ModuleGatewayClose,
    attempt = 1
  ): Promise<void> {
    if (this.#active.get(installationId) !== active) {
      return;
    }
    if (attempt === 1) {
      console.warn(
        `[module-program] ${installationId} Gateway session closed unexpectedly (${close.code}): ${close.reason}; settling failed`
      );
    }
    let claimed: Installation | null;
    try {
      claimed = await this.#claimOwnedTeardown(
        installationId,
        active,
        "stopping"
      );
    } catch (error) {
      if (attempt >= CLOSED_CLAIM_ATTEMPTS) {
        console.warn(
          `[module-program] ${installationId} could not claim its closed Program after ${attempt} attempts; closing only its own connection:`,
          error
        );
        this.#fenceLostLease(installationId, active);
        return;
      }
      this.#retryUnexpectedlyClosed(installationId, active, close, attempt + 1);
      return;
    }
    if (claimed === null) {
      this.#fenceLostLease(installationId, active);
      return;
    }
    const settleFailed = (generation: number) =>
      this.#settle(installationId, generation, "failed").catch(() => undefined);
    const observed = await this.#teardowns.observe(
      installationId,
      this.#beginTeardown(
        installationId,
        claimed.generation,
        active,
        close.reason
      ),
      { failed: settleFailed, settled: settleFailed }
    );
    if (observed.kind !== "pending") {
      await settleFailed(claimed.generation);
    }
  }

  #retryUnexpectedlyClosed(
    installationId: InstallationId,
    active: ActiveProgramRecord,
    close: ModuleGatewayClose,
    attempt: number
  ): void {
    this.#background.track(
      new Promise<void>((resolve) => {
        setTimeout(resolve, this.#observationMs);
      }).then(() =>
        this.#turns.run(installationId, () =>
          this.#failUnexpectedlyClosed(installationId, active, close, attempt)
        )
      )
    );
  }

  async #endFailedStart(
    installationId: InstallationId,
    generation: number,
    tornDown: boolean
  ): Promise<void> {
    if (!this.#closing.signal.aborted) {
      await this.#settle(installationId, generation, "failed").catch(
        () => undefined
      );
      return;
    }
    if (tornDown) {
      await this.#releaseOwnership(installationId, generation);
    }
  }

  async #endAbandonedStart(
    installationId: InstallationId,
    generation: number,
    tornDown: boolean
  ): Promise<void> {
    if (this.#closing.signal.aborted) {
      if (tornDown) {
        await this.#releaseOwnership(installationId, generation);
      }
      return;
    }
    const settled = await this.options.store.transaction(async (registry) => {
      if (!(await this.#startingAt(installationId, generation, registry))) {
        return false;
      }
      await registry.settleInstallationStatus({
        expectedGeneration: generation,
        installationId,
        now: this.#now(),
        status: "failed",
      });
      return true;
    });
    if (settled) {
      this.#notifySettled(installationId);
    }
  }

  async #releaseOwnership(
    installationId: InstallationId,
    generation: number
  ): Promise<void> {
    const installation = (
      await this.options.store.getGatewayContext(installationId)
    )?.installation;
    if (
      installation === undefined ||
      installation.generation !== generation ||
      installation.status !== "starting" ||
      installation.holder !== this.#ownership.holder ||
      (isUnownedInstallation(installation) &&
        installation.runtimeInstanceId === null)
    ) {
      return;
    }
    try {
      await this.options.store.setInstallationLease({
        expectedGeneration: generation,
        expectedHolder: installation.holder,
        expectedLeaseExpiresAt: installation.leaseExpiresAt,
        holder: null,
        installationId,
        leaseExpiresAt: null,
        now: this.#now(),
        runtimeInstanceId: null,
      });
    } catch (error) {
      if (!isOwnershipConflict(error)) {
        throw error;
      }
    }
  }

  #claimAbandonedStart(
    input: Parameters<ModuleProgramSupervisor["failStart"]>[0]
  ): Promise<Installation> {
    const claimTime = this.#now();
    const claimLeaseExpiry = leaseExpiryAt(this.#ownership, claimTime);
    return this.options.store.beginInstallationTransition({
      expectedGeneration: input.expectedGeneration,
      ...(input.expectedHolder === undefined
        ? {}
        : { expectedHolder: input.expectedHolder }),
      ...(input.expectedLeaseExpiresAt === undefined
        ? {}
        : { expectedLeaseExpiresAt: input.expectedLeaseExpiresAt }),
      ...(this.#ownership.holder === null
        ? {}
        : { holder: this.#ownership.holder }),
      installationId: input.installationId,
      ...(claimLeaseExpiry === null
        ? {}
        : { leaseExpiresAt: claimLeaseExpiry }),
      now: claimTime,
      status: "starting",
    });
  }

  #beginTeardown(
    installationId: InstallationId,
    generation: number,
    active: ActiveProgramRecord | undefined,
    reason: string
  ) {
    return this.#teardowns.begin({
      active,
      forgetActive: () => {
        if (
          active !== undefined &&
          this.#active.get(installationId) === active
        ) {
          active.stopRenewal?.();
          this.#active.delete(installationId);
        }
      },
      generation,
      installationId,
      reason,
    });
  }
}

type StartInput = Parameters<ModuleProgramSupervisor["start"]>[0];

function isOwnershipConflict(error: unknown): boolean {
  return (
    error instanceof ModuleStoreConflictError ||
    error instanceof ModuleStoreNotFoundError
  );
}
