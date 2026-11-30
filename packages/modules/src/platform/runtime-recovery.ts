import { type Clock, systemClock } from "@foundry/lib/time";
import type { Installation, InstallationId } from "../domain";
import { ModuleStoreConflictError, ModuleStoreNotFoundError } from "../errors";
import type { ModuleCommands } from "../modules";
import type { ModuleProgramLaunch, ModuleProgramSupervisor } from "./contracts";
import { ModuleProgramSupervisorError } from "./program-supervisor-errors";

export type ModuleRecoveryResult =
  | { readonly installationId: InstallationId; readonly kind: "started" }
  | {
      readonly installationId: InstallationId;
      readonly kind: "failed";
      readonly error: Error;
    };

export interface ModuleRuntimeRecovery {
  recover(input?: {
    readonly launch?: (
      installation: Installation
    ) => Promise<ModuleProgramLaunch>;
    readonly signal?: AbortSignal;
  }): Promise<readonly ModuleRecoveryResult[]>;
}

export interface CreateModuleRuntimeRecoveryOptions {
  readonly concurrency?: number;
  readonly now?: Clock;
  readonly store: Pick<ModuleCommands, "listInstallations">;
  readonly supervisor: Pick<
    ModuleProgramSupervisor,
    "active" | "failStart" | "ownership" | "start" | "takeOver"
  >;
}

const DEFAULT_CONCURRENCY = 3;

function failed(
  installation: Installation,
  error: unknown
): ModuleRecoveryResult {
  return {
    error: error instanceof Error ? error : new Error(String(error)),
    installationId: installation.id,
    kind: "failed",
  };
}

function isStaleOwnershipError(error: unknown): boolean {
  return (
    error instanceof ModuleStoreConflictError ||
    error instanceof ModuleStoreNotFoundError ||
    (error instanceof ModuleProgramSupervisorError &&
      (error.code === "stale-generation" ||
        error.code === "installation-not-found"))
  );
}

function isOwned(installation: Installation): boolean {
  return (
    installation.status === "starting" ||
    installation.status === "active" ||
    installation.status === "stopping"
  );
}

export function createModuleRuntimeRecovery(
  options: CreateModuleRuntimeRecoveryOptions
): ModuleRuntimeRecovery {
  const now = options.now ?? systemClock;
  const { ownership } = options.supervisor;

  async function listAllInstallations(): Promise<readonly Installation[]> {
    const installations: Installation[] = [];
    let cursor: string | undefined;
    do {
      const page = await options.store.listInstallations(
        cursor === undefined ? {} : { cursor }
      );
      installations.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return installations;
  }

  async function takeOverDead(): Promise<void> {
    const failures: unknown[] = [];
    const currentNow = now();
    for (const installation of await listAllInstallations()) {
      if (
        !isOwned(installation) ||
        (await options.supervisor.active(installation.id)) !== null ||
        !(await ownership.isOwnerDead(installation, currentNow))
      ) {
        continue;
      }
      await options.supervisor
        .takeOver({ installation, reason: "Recovering an abandoned Program" })
        .catch((error: unknown) => {
          if (!isStaleOwnershipError(error)) {
            failures.push(error);
          }
        });
    }
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, "Abandoned Module Programs failed");
    }
  }

  async function attempt(
    installation: Installation,
    launch: (installation: Installation) => Promise<ModuleProgramLaunch>,
    signal?: AbortSignal
  ): Promise<ModuleRecoveryResult> {
    let resolved: ModuleProgramLaunch;
    try {
      resolved = await launch(installation);
    } catch (error) {
      return signal?.aborted
        ? failed(installation, error)
        : failStart(installation, error);
    }
    try {
      await options.supervisor.start({
        expectedGeneration: installation.generation,
        installationId: installation.id,
        launch: resolved,
        mode: "automatic",
        ...(signal === undefined ? {} : { signal }),
      });
      return { installationId: installation.id, kind: "started" };
    } catch (error) {
      return failed(installation, error);
    }
  }

  async function failStart(
    installation: Installation,
    error: unknown
  ): Promise<ModuleRecoveryResult> {
    try {
      await options.supervisor.failStart({
        expectedGeneration: installation.generation,
        installationId: installation.id,
      });
    } catch (cleanupError) {
      if (cleanupError instanceof ModuleProgramSupervisorError) {
        const reason = error instanceof Error ? error.message : String(error);
        return failed(
          installation,
          new AggregateError(
            [error, cleanupError],
            `${reason}; ${cleanupError.message}`,
            { cause: error }
          )
        );
      }
      if (!isStaleOwnershipError(cleanupError)) {
        throw cleanupError;
      }
    }
    return failed(installation, error);
  }

  return {
    async recover(input = {}) {
      input.signal?.throwIfAborted();
      await takeOverDead();
      const { launch } = input;
      if (launch === undefined) {
        return Object.freeze([]);
      }
      input.signal?.throwIfAborted();
      const candidates = (await listAllInstallations()).filter(
        (installation) => installation.status === "idle" && installation.enabled
      );
      const results = new Map<InstallationId, ModuleRecoveryResult>();
      const limit = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
      let next = 0;
      await Promise.all(
        Array.from(
          { length: Math.min(limit, candidates.length) },
          async (): Promise<void> => {
            for (;;) {
              input.signal?.throwIfAborted();
              const installation = candidates[next];
              next += 1;
              if (installation === undefined) {
                return;
              }
              results.set(
                installation.id,
                await attempt(installation, launch, input.signal)
              );
            }
          }
        )
      );
      return Object.freeze(
        candidates.flatMap((installation) => {
          const result = results.get(installation.id);
          return result === undefined ? [] : [result];
        })
      );
    },
  };
}
