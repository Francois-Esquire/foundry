import { withAbort } from "@foundry/lib/abort";
import type {
  Installation,
  InstallationId,
  ModuleCommands,
  ModuleVersion,
} from "@foundry/modules";
import type { ModuleCapabilityProvider } from "@foundry/modules/gateway";
import {
  createModuleInstallations,
  ModuleActivationRefusedError,
  type ModulePlatform,
  ModuleProgramSupervisorError,
  type ModuleSelectedCheckouts,
} from "@foundry/modules/platform";
import type { WorksExecution } from "~/main/execution/contract";
import { WORKS_TASKS } from "~/shared/execution";
import { OBSERVATION } from "~/shared/observations";
import type {
  SandboxCapacity,
  SandboxReservation,
} from "../sandboxes/capacity";
import { type ModuleSettings, PROGRAM_SETTINGS_POLICY } from "../settings";
import type { ModuleRuntime } from "./controller";
import { ensureModuleInstallation, moduleInstallationId } from "./installation";
import { programResources, releaseRefusal } from "./preflight";
import { filesPersistence, type ModulePrivateFiles } from "./private-files";

export interface InstalledProgramsOptions {
  readonly capacity: Pick<SandboxCapacity, "acquire">;
  readonly execution: Pick<WorksExecution, "dispatch">;
  readonly files: Pick<ModulePrivateFiles, "stopped">;
  readonly now?: () => Date;
  readonly prepare?: () => Promise<void>;
  readonly providers: readonly ModuleCapabilityProvider[];
  readonly releases: Pick<ModuleSelectedCheckouts, "select">;
  readonly settings: Pick<ModuleSettings, "user">;
  readonly shutdown?: () => Promise<void>;
  readonly stopped?: (installationId: InstallationId) => Promise<void>;
  readonly stopRetryMs?: number;
  readonly store: ModuleCommands;
  readonly system: Pick<
    ModulePlatform,
    "invocations" | "programs" | "recovery"
  >;
}

type SlotPhase =
  | "starting"
  | "running"
  | "stopping"
  | "cleanup-pending"
  | "closed";

class ProgramSlot {
  readonly #closing = Promise.withResolvers<void>();
  readonly #onClosed: () => void;
  readonly #onCleanupPending: (slot: ProgramSlot) => void;
  readonly #stopProgram: () => Promise<void>;
  readonly #afterStop: () => Promise<void>;
  #activeClose: Promise<void> | undefined;
  #phase: SlotPhase = "starting";
  #reservation: SandboxReservation | undefined;
  retrying = false;

  constructor(options: {
    readonly afterStop: () => Promise<void>;
    readonly onCleanupPending: (slot: ProgramSlot) => void;
    readonly onClosed: () => void;
    readonly stopProgram: () => Promise<void>;
  }) {
    this.#afterStop = options.afterStop;
    this.#onCleanupPending = options.onCleanupPending;
    this.#onClosed = options.onClosed;
    this.#stopProgram = options.stopProgram;
  }

  get phase(): SlotPhase {
    return this.#phase;
  }

  get closed(): Promise<void> {
    return this.#closing.promise;
  }

  reserve(reservation: SandboxReservation): void {
    this.#reservation = reservation;
  }

  markRunning(): void {
    if (this.#phase === "starting") {
      this.#phase = "running";
    }
  }

  close(forceStop = false): Promise<void> {
    if (this.#phase === "closed") {
      return Promise.resolve();
    }
    this.#activeClose ??= this.#stop(forceStop).finally(() => {
      this.#activeClose = undefined;
    });
    return this.#activeClose;
  }

  async #stop(forceStop: boolean): Promise<void> {
    const needsProgramStop =
      this.#phase === "running" ||
      this.#phase === "cleanup-pending" ||
      forceStop;
    this.#phase = "stopping";
    if (!needsProgramStop) {
      this.#finish();
      return;
    }
    try {
      await this.#stopProgram();
    } catch (error) {
      this.#phase = "cleanup-pending";
      this.#closing.resolve();
      if (stillCleaning(error) && !this.retrying) {
        this.#onCleanupPending(this);
      }
      throw error;
    }
    try {
      await this.#afterStop();
    } finally {
      this.#finish();
    }
  }

  #finish(): void {
    if (this.#phase === "closed") {
      return;
    }
    this.#phase = "closed";
    this.#reservation?.release();
    this.#reservation = undefined;
    this.#onClosed();
    this.#closing.resolve();
  }
}

export function createInstalledPrograms(
  options: InstalledProgramsOptions
): ModuleRuntime {
  const { programs, recovery } = options.system;
  const { store } = options;
  const now = options.now ?? (() => new Date());
  const running = new Map<string, ProgramSlot>();
  const firstRetryMs = options.stopRetryMs ?? DEFAULT_STOP_RETRY_MS;
  const retries = new Set<ReturnType<typeof setTimeout>>();
  let shuttingDown = false;

  function scheduleCleanupRetry(slot: ProgramSlot, waitMs: number) {
    if (shuttingDown || slot.phase !== "cleanup-pending") {
      slot.retrying = false;
      return;
    }
    slot.retrying = true;
    const timer = setTimeout(() => {
      retries.delete(timer);
      slot.close(true).catch((error: unknown) => {
        if (stillCleaning(error)) {
          scheduleCleanupRetry(slot, Math.min(waitMs * 2, MAX_STOP_RETRY_MS));
        } else {
          slot.retrying = false;
        }
      });
    }, waitMs);
    timer.unref?.();
    retries.add(timer);
  }

  const installations = createModuleInstallations({
    checkouts: options.releases,
    invocations: options.system.invocations,
    programs,
    providers: options.providers,
    store,
  });

  let reconciled: Promise<void> | undefined;
  function reconcileOnce() {
    reconciled ??= recovery.recover().then(
      () => undefined,
      (error: unknown) => {
        reconciled = undefined;
        throw error;
      }
    );
    return reconciled;
  }
  reconcileOnce().catch(() => undefined);

  let prepared: Promise<void> | undefined;
  function prepare() {
    prepared ??= (async () => {
      await reconcileOnce();
      await options.prepare?.();
    })().catch((error: unknown) => {
      prepared = undefined;
      throw error;
    });
    return prepared;
  }

  function select(
    installation: Installation,
    version: ModuleVersion,
    signal: AbortSignal
  ): Promise<Installation> {
    return options.execution.dispatch(
      WORKS_TASKS.select,
      {
        correlation: {
          contentId: version.contentId,
          moduleId: version.moduleId,
        },
        signal,
      },
      async (context) => {
        const selected = await installations.selectVersion({
          installation,
          signal: context.signal,
          version,
        });
        context.observe({
          data: {
            contentId: version.contentId,
            moduleId: version.moduleId,
            tag: version.tag,
          },
          kind: "result",
          type: OBSERVATION.select,
        });
        return selected;
      }
    );
  }

  return {
    revoked({ installationId, capability }) {
      options.system.invocations.revoke({
        capability,
        installationId,
        reason: "The Grant was revoked",
      });
    },
    async shutdown() {
      shuttingDown = true;
      for (const timer of retries) {
        clearTimeout(timer);
      }
      retries.clear();
      await programs.shutdown("Works closed");
      await options.shutdown?.();
    },
    async start(version, signal) {
      signal.throwIfAborted();
      await prepare();
      signal.throwIfAborted();
      for (
        let previous = running.get(version.moduleId);
        previous;
        previous = running.get(version.moduleId)
      ) {
        if (previous.phase === "cleanup-pending") {
          await previous.close(true);
        } else {
          await withAbort(previous.closed, signal);
        }
        signal.throwIfAborted();
      }
      const installationId = moduleInstallationId(version.moduleId);
      const slot = new ProgramSlot({
        afterStop: async () => {
          await options.files.stopped(installationId);
          await options.stopped?.(installationId);
        },
        onCleanupPending: (pending) =>
          scheduleCleanupRetry(pending, firstRetryMs),
        onClosed: () => {
          if (running.get(version.moduleId) === slot) {
            running.delete(version.moduleId);
          }
        },
        stopProgram: async () => {
          if (await store.getGatewayContext(installationId)) {
            await installations.stop({
              installationId,
              reason: "Module app closed",
            });
          }
        },
      });
      running.set(version.moduleId, slot);
      try {
        const user = await options.settings.user(version.moduleId);
        const allocated = programResources(version, user);
        slot.reserve(
          await options.capacity.acquire(allocated.memoryBytes, { signal })
        );
        let installation = await ensureModuleInstallation(
          store,
          version,
          now()
        );
        if (installation.contentId !== version.contentId) {
          installation = await select(installation, version, signal);
        }
        signal.throwIfAborted();
        await installations
          .start({
            installation,
            launch: {
              files: filesPersistence(version.manifest),
              resources: allocated,
            },
            settings: { policy: PROGRAM_SETTINGS_POLICY, user },
            signal,
            version,
          })
          .catch((error: unknown) => {
            throw error instanceof ModuleActivationRefusedError
              ? releaseRefusal(error.facts)
              : error;
          });
        slot.markRunning();
        const endpoint = await programs.viewEndpoint({ installationId });
        if (!endpoint) {
          throw new Error("Module did not publish a view endpoint");
        }
        return { close: () => slot.close(true), origin: endpoint.origin };
      } catch (error) {
        await slot.close(signal.aborted).catch(() => undefined);
        throw error;
      }
    },
  };
}

const DEFAULT_STOP_RETRY_MS = 1000;
const MAX_STOP_RETRY_MS = 30_000;

function stillCleaning(error: unknown): boolean {
  return (
    error instanceof ModuleProgramSupervisorError &&
    error.code === "cleanup-pending"
  );
}
