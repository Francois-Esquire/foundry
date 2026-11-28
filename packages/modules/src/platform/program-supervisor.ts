import type { ContentId } from "@foundry/artifacts";
import { withAbort } from "@foundry/lib/abort";
import { KeyedQueue } from "@foundry/lib/keyed-queue";
import type { OwnerLiveness } from "@foundry/lib/process-identity";
import { createBackgroundTasks, type WaitUntil } from "../background-tasks";
import type { Installation, InstallationId, ModuleVersion } from "../domain";
import type {
  ModuleGateway,
  ModuleGatewaySession,
  ModuleRuntimeIdentity,
} from "../gateway/types";
import type { ModuleCommands } from "../modules";
import type { ModuleRuntimeSupport } from "../preflight";
import type { ModuleVersions } from "../version";
import { validateModuleActivation } from "./activation";
import { ModuleRuntimeCleanupError } from "./container-cleanup";
import type {
  ModuleProgramLaunch,
  ModuleProgramRuntimeAdapter,
  ModuleProgramRuntimeHandle,
  ModuleProgramSupervisor,
} from "./contracts";
import type { ModuleInstallationFiles } from "./files";
import {
  type ActiveProgramRecord,
  attachLiveProgram,
  detachLiveProgram,
  resolveSupervisorHolder,
} from "./program-attachment";
import {
  ModuleProgramSupervisorError,
  startupFailureMessage,
  supervisorError,
} from "./program-supervisor-errors";
import {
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
  readonly holder?: string;
  readonly leaseTtlMs?: number;
  readonly liveness?: OwnerLiveness;
  readonly now?: () => Date;
  readonly onSettledTransition?: (installationId: InstallationId) => void;
  readonly removeContainer: (containerId: string) => Promise<void>;
  readonly runtime: ModuleProgramRuntimeAdapter;
  readonly runtimeSupport?: ModuleRuntimeSupport;
  readonly stopRetainedContainer: (containerId: string) => Promise<void>;
  readonly store: ModuleCommands;
  readonly teardownObservationMs?: number;
  readonly versions: Pick<ModuleVersions, "load">;
  readonly waitUntil?: WaitUntil;
}

export function createModuleProgramSupervisor(
  options: CreateModuleProgramSupervisorOptions
): ModuleProgramSupervisor {
  return new DefaultModuleProgramSupervisor(options);
}

const DEFAULT_TEARDOWN_OBSERVATION_MS = 10_000;

class DefaultModuleProgramSupervisor implements ModuleProgramSupervisor {
  readonly #active = new Map<InstallationId, ActiveProgramRecord>();
  readonly #teardowns: ProgramTeardownTracker;
  readonly #turns = new KeyedQueue<InstallationId>();
  readonly #closing = new AbortController();
  readonly #background;
  readonly #holder: string | null;
  readonly #leaseTtlMs: number | undefined;
  readonly #now: () => Date;
  readonly #notifySettled: (installationId: InstallationId) => void;
  private readonly options: CreateModuleProgramSupervisorOptions;

  constructor(options: CreateModuleProgramSupervisorOptions) {
    if (
      options.leaseTtlMs !== undefined &&
      (!Number.isSafeInteger(options.leaseTtlMs) || options.leaseTtlMs <= 0)
    ) {
      throw new TypeError("Module lease TTL must be a positive safe integer");
    }
    this.options = options;
    this.#background = createBackgroundTasks(options.waitUntil);
    this.#leaseTtlMs = options.leaseTtlMs;
    this.#holder = resolveSupervisorHolder(options);
    this.#now = options.now ?? (() => new Date());
    this.#notifySettled = settledTransitionNotifier(
      options.onSettledTransition
    );
    this.#teardowns = new ProgramTeardownTracker({
      background: this.#background,
      files: options.files,
      observationMs:
        options.teardownObservationMs ?? DEFAULT_TEARDOWN_OBSERVATION_MS,
      settle: (installationId, generation, status) =>
        this.#settle(installationId, generation, status),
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
      if (this.#teardowns.has(input.installationId)) {
        throw supervisorError(
          "cleanup-pending",
          `Installation ${input.installationId} cleanup is still pending`
        );
      }
      const active = await attachLiveProgram({
        ...(input.expectedGeneration === undefined
          ? {}
          : { expectedGeneration: input.expectedGeneration }),
        gateway: this.options.gateway,
        holder: this.#holder,
        installationId: input.installationId,
        leaseExpiresAt: (now) => this.#leaseExpiresAt(now),
        leaseTtlMs: this.#leaseTtlMs,
        loadVersion: (installation, contentId) =>
          this.#version(installation, contentId),
        now: this.#now,
        runtime: this.options.runtime,
        signal,
        store: this.options.store,
      });
      this.#active.set(input.installationId, active);
      this.#observeUnexpectedClose(input.installationId, active);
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
      this.#active.delete(input.installationId);
      try {
        await detachLiveProgram({
          active,
          installationId: input.installationId,
          reason: input.reason,
        });
      } finally {
        await this.#background.drain();
      }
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
      const runtime = await this.#start({
        expectedGeneration: input.installation.generation,
        installationId: input.installation.id,
        launch: input.launch,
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
    return this.#turns.run(request.installationId, async () => {
      const current =
        request.expectedGeneration === undefined
          ? await this.options.store.loadGatewayContext(request.installationId)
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
        "disabled"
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
      const observed = await this.#teardowns.observe(
        installationId,
        this.#beginTeardown(
          installationId,
          expectedGeneration,
          undefined,
          "Automatic start abandoned"
        )
      );
      if (!this.#closing.signal.aborted) {
        const settled = await this.options.store.transaction(
          async (registry) => {
            if (
              !(await this.#startingAt(
                installationId,
                expectedGeneration,
                registry
              ))
            ) {
              return false;
            }
            await registry.settleInstallationStatus({
              expectedGeneration,
              installationId,
              now: this.#now(),
              status: "failed",
            });
            return true;
          }
        );
        if (settled) {
          this.#notifySettled(installationId);
        }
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
    return this.#turns.run(input.installationId, () => this.#release(input));
  }

  async #release(input: {
    readonly installationId: InstallationId;
    readonly expectedGeneration: number;
    readonly reason: string;
  }): Promise<void> {
    await this.#installationAt(input.installationId, input.expectedGeneration);
    const active = this.#active.get(input.installationId);
    if (active === undefined && !this.#teardowns.has(input.installationId)) {
      return;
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
    const observed = await this.#teardowns.observe(
      input.installationId,
      this.#beginTeardown(
        input.installationId,
        input.expectedGeneration,
        active,
        input.reason
      )
    );
    if (observed.kind === "settled") {
      return;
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
      await this.#release({ ...input, reason: "Deleting Module Installation" });
      let installation = await this.#installationAt(
        input.installationId,
        input.expectedGeneration
      );
      if (
        installation.status !== "disabled" &&
        installation.status !== "failed"
      ) {
        installation = await this.options.store.beginInstallationTransition({
          ...input,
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
    if (active?.handle.programOrigin === undefined) {
      return Promise.resolve(null);
    }
    return Promise.resolve({
      generation: active.runtime.generation,
      ...(active.handle.programHeaders === undefined
        ? {}
        : { headers: active.handle.programHeaders }),
      origin: active.handle.programOrigin,
    });
  }

  async shutdown(reason: string): Promise<void> {
    this.#closing.abort(new Error(reason));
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
    await this.#background.drain();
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
    if (this.#teardowns.has(input.installationId)) {
      throw supervisorError(
        "cleanup-pending",
        `Installation ${input.installationId} cleanup is still pending`
      );
    }

    const installation = await this.#installationAt(
      input.installationId,
      input.expectedGeneration
    );
    if (installation.containerId !== null) {
      await this.options.stopRetainedContainer(installation.containerId);
    }
    const baseGeneration = await this.#selectProposedVersion(input);
    const startTime = this.#now();
    const activating = await this.options.store.beginInstallationTransition({
      expectedGeneration: baseGeneration,
      ...(this.#holder === null ? {} : { holder: this.#holder }),
      installationId: input.installationId,
      ...(this.#leaseTtlMs === undefined
        ? {}
        : { leaseExpiresAt: this.#leaseExpiresAt(startTime) }),
      now: startTime,
      resetStartAttempts: input.mode !== "automatic",
      status: "starting",
    });

    let handle: ModuleProgramRuntimeHandle | undefined;
    let session: ModuleGatewaySession | undefined;
    try {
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
      await this.options.store.settleInstallationStatus({
        expectedGeneration: activating.generation,
        ...(this.#holder === null ? {} : { holder: this.#holder }),
        installationId: input.installationId,
        ...(this.#leaseTtlMs === undefined
          ? {}
          : { leaseExpiresAt: this.#leaseExpiresAt(activeTime) }),
        now: activeTime,
        runtimeInstanceId: handle.runtimeInstanceId,
        status: "active",
      });
      const active = Object.freeze({ handle, runtime, session });
      this.#active.set(input.installationId, active);
      this.#observeUnexpectedClose(input.installationId, active);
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
        cleanup
      );
      if (!this.#closing.signal.aborted) {
        await this.#settle(
          input.installationId,
          activating.generation,
          "failed"
        ).catch(() => undefined);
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
      version = await this.options.versions.load({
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

  #leaseExpiresAt(now: Date): Date | null {
    return this.#leaseTtlMs === undefined
      ? null
      : new Date(now.getTime() + this.#leaseTtlMs);
  }

  async #installationAt(
    installationId: InstallationId,
    expectedGeneration: number
  ): Promise<Installation> {
    const context = await this.options.store.loadGatewayContext(installationId);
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
    registry: Pick<ModuleCommands, "loadGatewayContext"> = this.options.store
  ): Promise<boolean> {
    const context = await registry.loadGatewayContext(installationId);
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
          this.#turns.run(installationId, async () => {
            if (this.#active.get(installationId) !== active) {
              return;
            }
            const { generation } = active.runtime;
            console.warn(
              `[module-program] ${installationId} Gateway session closed unexpectedly (${close.code}): ${close.reason}; settling failed`
            );
            await this.#teardowns.observe(
              installationId,
              this.#beginTeardown(
                installationId,
                generation,
                active,
                close.reason
              )
            );
            // biome-ignore lint/suspicious/noNestedPromises: Settling is best-effort inside the queued turn; this catch swallows only #settle's rejection so the turn still completes.
            await this.#settle(installationId, generation, "failed").catch(
              () => undefined
            );
          })
        );
      })
      .catch(() => undefined);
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
          this.#active.delete(installationId);
        }
      },
      generation,
      installationId,
      reason,
    });
  }
}

interface StartInput {
  readonly contentId?: ContentId;
  readonly expectedGeneration: number;
  readonly installationId: InstallationId;
  readonly launch: ModuleProgramLaunch;
  readonly mode?: "user" | "automatic";
  readonly signal?: AbortSignal;
}
