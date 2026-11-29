import {
  isProcessIdentity,
  type ProcessIdentity,
} from "@foundry/lib/process-identity";
import type { BackgroundTasks } from "../background-tasks";
import type { InstallationId } from "../domain";
import type { ModuleCommands } from "../modules";
import type { ModuleInstallationFiles } from "./files";
import type { ActiveProgramRecord } from "./program-attachment";
import { supervisorError } from "./program-supervisor-errors";

export interface TeardownRecord {
  failed: boolean;
  generation: number;
  readonly retry: () => Promise<void>;
  readonly task: Promise<void>;
}

export type TeardownObservation =
  | { readonly kind: "settled" }
  | { readonly kind: "pending" }
  | { readonly kind: "failed"; readonly error: unknown };

export class ProgramTeardownTracker {
  readonly #records = new Map<InstallationId, TeardownRecord>();
  readonly #background: BackgroundTasks;
  readonly #files: Pick<ModuleInstallationFiles, "release">;
  readonly #observationMs: number;
  readonly #settle: (
    installationId: InstallationId,
    generation: number,
    status: "disabled"
  ) => Promise<unknown>;
  readonly #stopRetainedContainer: (containerId: string) => Promise<void>;
  readonly #store: Pick<ModuleCommands, "getGatewayContext">;

  constructor(options: {
    readonly background: BackgroundTasks;
    readonly files: Pick<ModuleInstallationFiles, "release">;
    readonly observationMs: number;
    readonly settle: (
      installationId: InstallationId,
      generation: number,
      status: "disabled"
    ) => Promise<unknown>;
    readonly stopRetainedContainer: (containerId: string) => Promise<void>;
    readonly store: Pick<ModuleCommands, "getGatewayContext">;
  }) {
    this.#background = options.background;
    this.#files = options.files;
    this.#observationMs = options.observationMs;
    this.#settle = options.settle;
    this.#stopRetainedContainer = options.stopRetainedContainer;
    this.#store = options.store;
  }

  has(installationId: InstallationId): boolean {
    return this.#records.has(installationId);
  }

  entries(): [InstallationId, TeardownRecord][] {
    return [...this.#records];
  }

  record(
    installationId: InstallationId,
    generation: number,
    retry: () => Promise<void>
  ): TeardownRecord {
    const record: TeardownRecord = {
      failed: false,
      generation,
      retry,
      task: Promise.resolve()
        .then(retry)
        .catch((error: unknown) => {
          record.failed = true;
          throw error;
        }),
    };
    this.#records.set(installationId, record);
    record.task.catch(() => undefined);
    return record;
  }

  begin(input: {
    readonly active: ActiveProgramRecord | undefined;
    readonly forgetActive: () => void;
    readonly generation: number;
    readonly installationId: InstallationId;
    readonly reason: string;
  }): TeardownRecord {
    const existing = this.#records.get(input.installationId);
    if (existing !== undefined) {
      existing.generation = input.generation;
      return existing.failed
        ? this.record(input.installationId, input.generation, existing.retry)
        : existing;
    }
    input.forgetActive();
    return this.record(input.installationId, input.generation, () =>
      input.active === undefined
        ? this.#releaseRetained(input.installationId)
        : this.#teardownActive(
            input.installationId,
            input.active,
            input.reason,
            input.forgetActive
          )
    );
  }

  async observe(
    installationId: InstallationId,
    record: TeardownRecord,
    lateStatus?: "disabled"
  ): Promise<TeardownObservation> {
    const observed = await observeTeardown(record.task, this.#observationMs);
    if (observed.kind === "settled") {
      this.#records.delete(installationId);
    } else if (observed.kind === "pending") {
      this.#background.track(
        record.task.then(async () => {
          if (this.#records.get(installationId) !== record) {
            return;
          }
          this.#records.delete(installationId);
          if (lateStatus !== undefined) {
            await this.#settle(installationId, record.generation, lateStatus);
          }
        })
      );
    }
    return observed;
  }

  async boundedClose(
    session: Pick<ActiveProgramRecord["session"], "close">,
    reason: string,
    failures: unknown[]
  ): Promise<TeardownObservation> {
    const closing = session.close(reason);
    const observed = await observeTeardown(closing, this.#observationMs);
    if (observed.kind === "failed") {
      failures.push(observed.error);
    } else if (observed.kind === "pending") {
      this.#background.track(closing);
    }
    return observed;
  }

  async #teardownActive(
    installationId: InstallationId,
    active: ActiveProgramRecord,
    reason: string,
    forgetActive: () => void
  ): Promise<void> {
    active.stopRenewal?.();
    const failures: unknown[] = [];
    await this.boundedClose(active.session, reason, failures);
    const before = failures.length;
    await attempt(() => active.handle.stop(reason), failures);
    if (failures.length === before) {
      await attempt(() => this.#files.release(installationId), failures);
    }
    forgetActive();
    if (failures.length > 0) {
      throw supervisorError(
        "teardown-failed",
        `Could not completely stop Installation ${installationId}`,
        failures[0]
      );
    }
  }

  async #releaseRetained(installationId: InstallationId): Promise<void> {
    const context = await this.#store.getGatewayContext(installationId);
    const containerId = context?.installation.containerId ?? null;
    if (containerId !== null) {
      try {
        await this.#stopRetainedContainer(containerId);
      } catch (error) {
        throw supervisorError(
          "teardown-failed",
          `Could not completely stop Installation ${installationId}`,
          error
        );
      }
    }
    await this.#files.release(installationId);
  }
}

export function observeTeardown(
  task: Promise<void>,
  timeoutMs: number
): Promise<TeardownObservation> {
  return new Promise((resolve) => {
    const timeout = setTimeout(
      () => {
        resolve({ kind: "pending" });
      },
      Math.max(0, timeoutMs)
    );
    task.then(
      () => {
        clearTimeout(timeout);
        resolve({ kind: "settled" });
      },
      (error: unknown) => {
        clearTimeout(timeout);
        resolve({ error, kind: "failed" });
      }
    );
  });
}

export async function attempt(
  operation: () => Promise<void>,
  failures: unknown[]
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    failures.push(error);
  }
}

export function settledTransitionNotifier(
  observer: ((installationId: InstallationId) => void) | undefined
): (installationId: InstallationId) => void {
  return (installationId) => {
    try {
      observer?.(installationId);
    } catch (error) {
      console.error(
        `[modules] settled-transition observer failed for ${installationId}:`,
        error
      );
    }
  };
}

const PROCESS_HOLDER_PREFIX = "proc:";
const DIGITS = /^\d+$/;

export function encodeProcessHolder(identity: ProcessIdentity): string {
  return `${PROCESS_HOLDER_PREFIX}${String(identity.pid)}:${identity.started ?? ""}`;
}

export function decodeProcessHolder(holder: string): ProcessIdentity | null {
  if (!holder.startsWith(PROCESS_HOLDER_PREFIX)) {
    return null;
  }
  const rest = holder.slice(PROCESS_HOLDER_PREFIX.length);
  const separator = rest.indexOf(":");
  if (separator <= 0) {
    return null;
  }
  const pidText = rest.slice(0, separator);
  if (!DIGITS.test(pidText)) {
    return null;
  }
  const pid = Number(pidText);
  const startedText = rest.slice(separator + 1);
  const candidate: ProcessIdentity = {
    pid,
    started: startedText.length === 0 ? null : startedText,
  };
  return isProcessIdentity(candidate) ? candidate : null;
}
