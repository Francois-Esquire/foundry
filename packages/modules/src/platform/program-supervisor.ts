import type { ContentId } from "@foundry/artifacts";
import { withAbort } from "@foundry/lib/abort";
import { KeyedQueue } from "@foundry/lib/keyed-queue";
import { type Clock, systemClock } from "@foundry/lib/time";
import { type ModuleAccess, transactionalCarryOver } from "../access";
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
import type { ModuleAccessRequest } from "../grants";
import type { ModuleCommands, Modules } from "../modules";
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
  startHeldLeaseRenewal,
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
  readonly ownership: ResolvedModuleOwnership;
  readonly #active = new Map<InstallationId, ActiveProgramRecord>();
  readonly #detaching = new Map<InstallationId, Promise<void>>();
  readonly #observationMs: number;
  readonly #teardowns: ProgramTeardownTracker;
  readonly #turns = new KeyedQueue<InstallationId>();
  readonly #closing = new AbortController();
  readonly #background;
  readonly #now: Clock;
  readonly #notifySettled: (installationId: InstallationId) => void;
  private readonly options: CreateModuleProgramSupervisorOptions;

  constructor(options: CreateModuleProgramSupervisorOptions) {
    this.options = options;
    this.ownership = resolveModuleOwnership(options.ownership);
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
        ownership: this.ownership,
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
        holder: this.ownership.holder,
        installationId: input.installationId,
        now: this.#now,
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
    readonly reason: string;
  }): Promise<void> {
    return this.#turns.run(request.installationId, () => this.#stop(request));
  }

  failStart(
    input: Parameters<ModuleProgramSupervisor["failStart"]>[0]
  ): Promise<void> {
    return this.#turns.run(input.installationId, async () => {
      this.#assertOpen();
      const { installationId } = input;
      const installation = await this.#installationAt(
        installationId,
        input.expectedGeneration
      );
      if (installation.status !== "idle" || !installation.enabled) {
        return;
      }
      if (this.#active.has(installationId)) {
        throw supervisorError(
          "already-active",
          `Installation ${installationId} already has another Runtime Instance`
        );
      }
      const stopping = await this.options.store.transaction(
        async (registry) => {
          const starting = await registry.startInstallation({
            ...this.#held(installationId, installation.generation),
            by: "automatic",
          });
          return await registry.stopInstallation({
            ...this.#held(installationId, starting.generation),
            by: "failure",
          });
        }
      );
      await this.#tearDown(stopping, undefined, "Automatic start abandoned");
    });
  }

  takeOver(
    input: Parameters<ModuleProgramSupervisor["takeOver"]>[0]
  ): Promise<void> {
    return this.#turns.run(input.installation.id, async () => {
      this.#assertOpen();
      const { installation } = input;
      if (this.#active.has(installation.id)) {
        throw supervisorError(
          "already-active",
          `Installation ${installation.id} is still run by this host`
        );
      }
      const stopping = await this.options.store.stopInstallation({
        ...this.#held(installation.id, installation.generation),
        by: "takeover",
        expectedHolder: installation.holder,
        expectedLeaseExpiresAt: installation.leaseExpiresAt,
      });
      await this.#tearDown(stopping, undefined, input.reason);
    });
  }

  release(input: {
    readonly installationId: InstallationId;
    readonly expectedGeneration: number;
    readonly reason: string;
  }): Promise<void> {
    return this.#turns.run(input.installationId, () => this.#release(input));
  }

  async #release(input: {
    readonly installationId: InstallationId;
    readonly expectedGeneration: number;
    readonly reason: string;
  }): Promise<void> {
    const active = this.#active.get(input.installationId);
    const pending = this.#teardowns.get(input.installationId);
    if (active === undefined) {
      if (pending !== undefined) {
        await this.#finishTeardown(input.installationId, pending.generation);
      }
      return;
    }
    if (active.runtime.generation !== input.expectedGeneration) {
      throw supervisorError(
        "stale-generation",
        `Runtime Instance generation is ${active.runtime.generation}, not ${input.expectedGeneration}`
      );
    }
    active.stopRenewal?.();
    let stopping: Installation;
    try {
      stopping = await this.options.store.stopInstallation({
        ...this.#held(input.installationId, active.runtime.generation),
        by: "release",
      });
    } catch (error) {
      this.#fenceLostLease(input.installationId, active);
      if (isOwnershipConflict(error)) {
        return;
      }
      throw error;
    }
    await this.#tearDown(stopping, active, input.reason);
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
        (installation.status !== "idle" && installation.status !== "failed") ||
        this.#active.has(input.installationId)
      ) {
        throw supervisorError(
          "already-active",
          "Stop the Installation before selecting a version"
        );
      }
      this.#assertNoPendingCleanup(input.installationId);
      const signal = this.#turnSignal(input.signal);
      signal.throwIfAborted();
      const changing = installation.contentId !== input.contentId;
      const version =
        input.selection || changing
          ? await this.#version(installation, input.contentId)
          : undefined;
      let postCommitFailure: { readonly error: unknown } | undefined;
      const record = async () => {
        const requests =
          input.selection && version !== undefined
            ? await withAbort(
                input.selection.access.requests({ installation, version }),
                signal
              )
            : undefined;
        await this.#prepareVersionSelection(installation, changing, signal);
        const outcome = await this.#commitVersionSelection({
          access: input.selection?.access,
          changing,
          installation,
          requests,
          version,
        });
        this.#notifySettled(input.installationId);
        if (outcome.postCommitFailure !== undefined) {
          ({ postCommitFailure } = outcome);
        }
        return outcome.selected;
      };
      const selected =
        input.selection?.checkouts?.select && version !== undefined
          ? await input.selection.checkouts.select(version, record, signal)
          : await record();
      if (postCommitFailure !== undefined) {
        throw postCommitFailure.error;
      }
      return selected;
    });
  }

  delete(input: {
    readonly installationId: InstallationId;
    readonly expectedGeneration: number;
  }): Promise<void> {
    return this.#turns.run(input.installationId, async () => {
      this.#assertOpen();
      let installation = await this.#installationAt(
        input.installationId,
        input.expectedGeneration
      );
      if (
        installation.status !== "idle" ||
        this.#teardowns.get(input.installationId) !== undefined
      ) {
        await this.#stop({
          expectedGeneration: installation.generation,
          installationId: input.installationId,
          reason: "Deleting Module Installation",
        });
        installation = await this.#current(input.installationId);
      }
      if (installation.status !== "idle" && installation.status !== "failed") {
        throw supervisorError(
          installation.status === "stopping"
            ? "cleanup-pending"
            : "already-active",
          `Installation ${input.installationId} is ${installation.status}${installation.holder === null ? "" : ` under ${installation.holder}`}`
        );
      }
      this.#assertNoPendingCleanup(input.installationId);
      const reserved = await this.options.store.transaction(
        async (registry) => {
          const started = await registry.startInstallation({
            ...this.#held(input.installationId, installation.generation),
            by: "user",
          });
          return registry.stopInstallation({
            ...this.#held(input.installationId, started.generation),
            by: "user",
          });
        }
      );
      await this.#deleteReserved(reserved);
      this.#notifySettled(input.installationId);
    });
  }

  async #deleteReserved(reserved: Installation): Promise<void> {
    let leaseLost = false;
    let { leaseExpiresAt } = reserved;
    const assertLeaseHeld = () => {
      if (
        leaseLost ||
        (leaseExpiresAt !== null && leaseExpiresAt <= this.#now())
      ) {
        leaseLost = true;
        throw supervisorError(
          "cleanup-pending",
          `Installation ${reserved.id} delete lost its ownership lease`
        );
      }
    };
    const stopRenewal = startHeldLeaseRenewal({
      generation: reserved.generation,
      installationId: reserved.id,
      leaseExpiresAt: reserved.leaseExpiresAt,
      now: this.#now,
      onLeaseLost: () => {
        leaseLost = true;
      },
      onRenewed: (nextLeaseExpiresAt) => {
        leaseExpiresAt = nextLeaseExpiresAt;
      },
      ownership: this.ownership,
      store: this.options.store,
    });
    try {
      assertLeaseHeld();
      if (reserved.containerId !== null) {
        await this.options.removeContainer(reserved.containerId);
        assertLeaseHeld();
      }
      await this.options.files.delete(reserved.id);
      assertLeaseHeld();
      await this.options.store.deleteInstallation({
        expectedGeneration: reserved.generation,
        holder: this.ownership.holder,
        installationId: reserved.id,
      });
    } catch (error) {
      stopRenewal();
      if (!leaseLost) {
        await this.options.store
          .settleInstallation({
            ...this.#held(reserved.id, reserved.generation),
            to: "stopped",
          })
          .catch(() => undefined);
      }
      throw error;
    } finally {
      stopRenewal();
    }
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
    await this.#turns.idle();
    const failures: unknown[] = [];
    const releases = [
      ...this.#teardowns.entries().map(([installationId, teardown]) => ({
        expectedGeneration: teardown.generation,
        installationId,
      })),
      ...[...this.#active].map(([installationId, active]) => ({
        expectedGeneration: active.runtime.generation,
        installationId,
      })),
    ];
    for (const release of releases) {
      await this.release({ ...release, reason }).catch((error: unknown) => {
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
    if (installation.status !== "idle" && installation.status !== "failed") {
      throw supervisorError(
        "already-active",
        `Installation ${input.installationId} is ${installation.status}${installation.holder === null ? "" : ` under ${installation.holder}`}`
      );
    }
    const baseGeneration = await this.#selectProposedVersion(input);
    const starting = await this.options.store.startInstallation({
      ...this.#held(input.installationId, baseGeneration),
      by: input.mode === "automatic" ? "automatic" : "user",
    });

    let handle: ModuleProgramRuntimeHandle | undefined;
    let session: ModuleGatewaySession | undefined;
    let heldGeneration = starting.generation;
    try {
      if (installation.containerId !== null) {
        await this.options.stopRetainedContainer(installation.containerId);
      }
      const version = await this.#loadSelection(
        input.installationId,
        starting.generation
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
        generation: starting.generation,
        installationId: input.installationId,
        launch: input.launch,
        version,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      input.signal?.throwIfAborted();
      const runtime: ModuleRuntimeIdentity = Object.freeze({
        contentId: version.contentId,
        generation: starting.generation,
        installationId: input.installationId,
        runtimeInstanceId: handle.runtimeInstanceId,
      });
      session = await this.options.gateway.connect({
        capabilities: version.manifest.capabilities,
        runtime,
        transport: handle.transport,
      });
      await this.#loadSelection(input.installationId, starting.generation);
      input.signal?.throwIfAborted();
      const activeTime = this.#now();
      const leaseExpiresAt = this.ownership.leaseExpiry(activeTime);
      const settled = await this.options.store.settleInstallation({
        expectedGeneration: starting.generation,
        holder: this.ownership.holder,
        installationId: input.installationId,
        leaseExpiresAt,
        now: activeTime,
        runtimeInstanceId: handle.runtimeInstanceId,
        to: "active",
      });
      heldGeneration = settled.generation;
      await this.options.files.discardBackup(input.installationId);
      const active: ActiveProgramRecord = {
        handle,
        leaseExpiresAt,
        runtime,
        session,
      };
      this.#activateLocal(input.installationId, active);
      this.#notifySettled(input.installationId);
      return runtime;
    } catch (error) {
      let runtimeCleanup =
        error instanceof ModuleRuntimeCleanupError ? error.cleanup : undefined;
      const interrupted =
        this.#closing.signal.aborted || input.signal?.aborted === true;
      const claimStopping = () =>
        this.options.store
          .stopInstallation({
            ...this.#held(input.installationId, heldGeneration),
            by: interrupted ? "release" : "failure",
          })
          .catch((claimError: unknown) =>
            isOwnershipConflict(claimError) ? null : undefined
          );
      let stopping = await claimStopping();
      const cleanup = this.#teardowns.record(
        input.installationId,
        stopping?.generation ?? heldGeneration,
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
        async () => {
          if (stopping === undefined) {
            stopping = await claimStopping();
          }
          if (stopping) {
            await this.#settleStopped(
              input.installationId,
              stopping.generation
            );
          }
        }
      );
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

  async #stop(request: {
    readonly installationId: InstallationId;
    readonly expectedGeneration?: number;
    readonly reason: string;
  }): Promise<void> {
    const installation =
      request.expectedGeneration === undefined
        ? await this.#currentOrNull(request.installationId)
        : await this.#installationAt(
            request.installationId,
            request.expectedGeneration
          );
    if (installation === null) {
      return;
    }
    const active = this.#active.get(request.installationId);
    if (
      active !== undefined &&
      active.runtime.generation !== installation.generation
    ) {
      throw supervisorError(
        "stale-generation",
        `Runtime Instance generation is ${active.runtime.generation}, not ${installation.generation}`
      );
    }
    if (installation.status === "idle" && !installation.enabled) {
      return;
    }
    const stopped = await this.options.store.stopInstallation({
      ...this.#held(request.installationId, installation.generation),
      by: "user",
    });
    if (stopped.status !== "stopping") {
      this.#notifySettled(request.installationId);
      return;
    }
    if (stopped.holder !== this.ownership.holder) {
      return;
    }
    await this.#tearDown(stopped, active, request.reason);
  }

  async #tearDown(
    stopping: Installation,
    active: ActiveProgramRecord | undefined,
    reason: string
  ): Promise<void> {
    const installationId = stopping.id;
    const record = this.#teardowns.begin({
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
      generation: stopping.generation,
      installationId,
      reason,
    });
    const observed = await this.#teardowns.observe(
      installationId,
      record,
      (generation) => this.#settleStopped(installationId, generation)
    );
    if (observed.kind === "pending") {
      throw supervisorError(
        "cleanup-pending",
        `Installation ${installationId} cleanup is still pending`
      );
    }
    if (observed.kind === "failed") {
      throw observed.error;
    }
  }

  async #finishTeardown(
    installationId: InstallationId,
    generation: number
  ): Promise<void> {
    const installation = await this.#installationAt(installationId, generation);
    await this.#tearDown(installation, undefined, "Retrying cleanup");
  }

  async #settleStopped(
    installationId: InstallationId,
    generation: number
  ): Promise<void> {
    const settle = (expectedGeneration: number) =>
      this.options.store.settleInstallation({
        expectedGeneration,
        holder: this.ownership.holder,
        installationId,
        now: this.#now(),
        to: "stopped",
      });
    try {
      await settle(generation);
    } catch (error) {
      if (!isOwnershipConflict(error)) {
        throw error;
      }
      const current = await this.#currentOrNull(installationId);
      if (
        current?.status !== "stopping" ||
        current.holder !== this.ownership.holder
      ) {
        return;
      }
      await settle(current.generation);
    }
    this.#notifySettled(installationId);
  }

  #held(installationId: InstallationId, expectedGeneration: number) {
    const now = this.#now();
    return {
      expectedGeneration,
      holder: this.ownership.holder,
      installationId,
      leaseExpiresAt: this.ownership.leaseExpiry(now),
      now,
    };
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
      ownership: this.ownership,
      store: this.options.store,
    });
    this.#active.set(installationId, active);
    this.#observeUnexpectedClose(installationId, active);
  }

  #assertNoPendingCleanup(installationId: InstallationId): void {
    if (
      this.#teardowns.get(installationId) !== undefined ||
      this.#detaching.has(installationId)
    ) {
      throw supervisorError(
        "cleanup-pending",
        `Installation ${installationId} cleanup is still pending`
      );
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

  async #prepareVersionSelection(
    installation: Installation,
    changing: boolean,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted();
    if (installation.containerId !== null) {
      await this.options.stopRetainedContainer(installation.containerId);
    }
    signal.throwIfAborted();
    if (changing) {
      await this.options.files.backup(installation.id);
    }
    signal.throwIfAborted();
  }

  async #commitVersionSelection(input: {
    readonly access: Pick<ModuleAccess, "requests" | "carryOver"> | undefined;
    readonly changing: boolean;
    readonly installation: Installation;
    readonly requests: readonly ModuleAccessRequest[] | undefined;
    readonly version: ModuleVersion | undefined;
  }): Promise<{
    readonly postCommitFailure?: { readonly error: unknown };
    readonly selected: Installation;
  }> {
    const { access, changing, installation, requests, version } = input;
    const selectIn = (
      registry: Pick<Modules, "getGatewayContext" | "selectInstallationVersion">
    ) =>
      changing && version !== undefined
        ? registry.selectInstallationVersion({
            expectedGeneration: installation.generation,
            installationId: installation.id,
            now: this.#now(),
            version,
          })
        : installationAtIn(registry, installation.id, installation.generation);
    if (access === undefined || requests === undefined) {
      return { selected: await selectIn(this.options.store) };
    }
    const carryOverInTx = transactionalCarryOver(access, this.options.store);
    if (carryOverInTx !== undefined) {
      let committed: Installation | undefined;
      try {
        const selected = await this.options.store.transaction(
          async (registry, effects) => {
            const next = await selectIn(registry);
            // Mark commit before carry-over effects so a post-commit failure does not roll back the swapped checkout.
            effects.afterCommit(() => {
              committed = next;
              return Promise.resolve();
            });
            await carryOverInTx({
              effects,
              expectedGeneration: next.generation,
              installationId: next.id,
              registry,
              requests,
            });
            return next;
          }
        );
        return { selected };
      } catch (error) {
        if (committed !== undefined) {
          return { postCommitFailure: { error }, selected: committed };
        }
        throw error;
      }
    }
    const priorVersion = changing
      ? await this.#version(installation, installation.contentId)
      : undefined;
    const selected = await selectIn(this.options.store);
    try {
      await access.carryOver({
        expectedGeneration: selected.generation,
        installationId: selected.id,
        requests,
      });
    } catch (error) {
      if (priorVersion !== undefined) {
        await this.options.store
          .selectInstallationVersion({
            expectedGeneration: selected.generation,
            installationId: selected.id,
            now: this.#now(),
            version: priorVersion,
          })
          .catch(() => undefined);
      }
      throw error;
    }
    return { selected };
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
    const installation = await this.#current(installationId);
    if (installation.generation !== expectedGeneration) {
      throw supervisorError(
        "stale-generation",
        `Installation generation is ${installation.generation}, not ${expectedGeneration}`
      );
    }
    return installation;
  }

  async #current(installationId: InstallationId): Promise<Installation> {
    const installation = await this.#currentOrNull(installationId);
    if (installation === null) {
      throw supervisorError(
        "installation-not-found",
        `Installation ${installationId} was not found`
      );
    }
    return installation;
  }

  async #currentOrNull(
    installationId: InstallationId
  ): Promise<Installation | null> {
    const context = await this.options.store.getGatewayContext(installationId);
    return context?.installation ?? null;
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
        `[module-program] ${installationId} Gateway session closed unexpectedly (${close.code}): ${close.reason}; tearing it down as a failure`
      );
    }
    active.stopRenewal?.();
    let stopping: Installation;
    try {
      stopping = await this.options.store.stopInstallation({
        ...this.#held(installationId, active.runtime.generation),
        by: "failure",
      });
    } catch (error) {
      if (isOwnershipConflict(error)) {
        this.#fenceLostLease(installationId, active);
        return;
      }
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
    await this.#tearDown(stopping, active, close.reason).catch(() => undefined);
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
}

type StartInput = Parameters<ModuleProgramSupervisor["start"]>[0];

function isOwnershipConflict(error: unknown): boolean {
  return (
    error instanceof ModuleStoreConflictError ||
    error instanceof ModuleStoreNotFoundError
  );
}

async function installationAtIn(
  registry: Pick<Modules, "getGatewayContext">,
  installationId: InstallationId,
  expectedGeneration: number
): Promise<Installation> {
  const context = await registry.getGatewayContext(installationId);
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
