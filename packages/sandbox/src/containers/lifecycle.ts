import { SandboxError } from "../errors";
import { assertNotAborted } from "../sandbox-adapter";
import type { ContainerStore } from "../store/index";
import type { ContainerRow } from "../store/schema";
import type {
  Container,
  ContainerQuery,
  CreateContainersOptions,
} from "./contracts";
import { CONTAINER_ID_LABEL, CONTAINER_STORE_LABEL } from "./defaults";
import type { ContainerSpec } from "./driver";
import { enteredEvent, sandboxEvent } from "./events";
import { type AttachedContainer, attachContainer } from "./facets";
import {
  type createInventory,
  isForeignNativeName,
  nextNativeName,
} from "./inventory";
import type { ContainerReleases } from "./releases";
import {
  assertDriverSupports,
  type ContainerSpecInput,
  parseContainerSpecInput,
  resolveContainerSpec,
} from "./spec";

export type RowPatch = Partial<
  Pick<ContainerRow, "nativeId" | "spec" | "status">
>;

export interface Live {
  handles: number;
  labels: Readonly<Record<string, string>>;
  nativeId: string;
  pausing?: Promise<void> | undefined;
  release?: () => Promise<void>;
  row: ContainerRow;
  spec: ContainerSpec;
  turn: Promise<void>;
  vm: AttachedContainer;
}

export interface PendingBringUp {
  readonly kind: "open" | "resume" | "start";
  readonly promise: Promise<Live>;
}

export const ACTIVE_STATUSES: ReadonlySet<ContainerRow["status"]> = new Set([
  "paused",
  "restarting",
  "running",
  "starting",
]);

export function isNoOpPatch(current: ContainerRow, applied: RowPatch): boolean {
  return (
    (applied.nativeId === undefined || applied.nativeId === current.nativeId) &&
    (applied.spec === undefined || applied.spec === current.spec) &&
    (applied.status === undefined || applied.status === current.status)
  );
}

export function isSupersededRow(
  expected: ContainerRow,
  current: ContainerRow
): boolean {
  return (
    expected.nativeId !== undefined &&
    current.nativeId !== undefined &&
    current.nativeId !== expected.nativeId
  );
}

export function assertOwnNativeName(
  id: string,
  nativeId: string | undefined
): void {
  if (nativeId !== undefined && isForeignNativeName(id, nativeId)) {
    throw new SandboxError(
      "invalid_contract",
      `container ${id} records the native name ${nativeId}, which is not one of its own`
    );
  }
}

export function filterContainerRows(
  rows: readonly ContainerRow[],
  query: ContainerQuery
): readonly ContainerRow[] {
  const statuses =
    query.status === undefined
      ? undefined
      : new Set(Array.isArray(query.status) ? query.status : [query.status]);
  return Object.freeze(
    rows.filter((row) => {
      if (statuses !== undefined && !statuses.has(row.status)) {
        return false;
      }
      if (query.holder !== undefined && row.holder !== query.holder) {
        return false;
      }
      return true;
    })
  );
}

export function createContainerHandle(
  entry: Live,
  live: ReadonlyMap<string, Live>,
  release: (entry: Live) => Promise<void>
): Container {
  entry.handles += 1;
  let close: (() => Promise<void>) | undefined;
  return Object.freeze({
    close() {
      if (close === undefined) {
        entry.handles -= 1;
        if (entry.handles === 0 && live.get(entry.row.id) === entry) {
          close = () => release(entry);
        } else if (entry.handles === 0 && entry.pausing !== undefined) {
          const pendingPause = entry.pausing;
          close = async () => {
            await pendingPause.catch(() => undefined);
            if (entry.release !== undefined) {
              await entry.release();
            } else if (
              live.get(entry.row.id) === entry &&
              entry.handles === 0
            ) {
              await release(entry);
            }
          };
        } else {
          close = () => Promise.resolve();
        }
      }
      return close();
    },
    get commands() {
      return entry.vm.facets.commands;
    },
    get env() {
      return entry.vm.facets.env;
    },
    get files() {
      return entry.vm.facets.files;
    },
    id: entry.row.id,
    get ports() {
      return entry.vm.facets.ports;
    },
    get processes() {
      return entry.vm.facets.processes;
    },
    get row() {
      return entry.row;
    },
    get services() {
      return entry.vm.facets.services;
    },
    get shell() {
      return entry.vm.facets.shell;
    },
    get storage() {
      return entry.vm.facets.storage;
    },
    get volumes() {
      return entry.vm.facets.volumes;
    },
    get workingDirectory() {
      return entry.vm.facets.workingDirectory;
    },
  });
}

async function pauseLiveHandle(
  driver: CreateContainersOptions["driver"],
  entry: Live
): Promise<void> {
  if (entry.vm.handle.pause !== undefined) {
    await entry.vm.handle.pause();
    return;
  }
  if (driver.pauseResource === undefined) {
    throw new SandboxError(
      "unsupported",
      "driver does not support pausing live containers"
    );
  }
  await driver.pauseResource(entry.nativeId);
}

export interface ContainerLifecycleContext {
  readonly assertNotClaimedElsewhere: (row: ContainerRow) => void;
  readonly clock: () => number;
  readonly driver: CreateContainersOptions["driver"];
  readonly holder: string;
  readonly inventory: ReturnType<typeof createInventory>;
  readonly isStopped: () => boolean;
  readonly live: Map<string, Live>;
  readonly options: CreateContainersOptions;
  readonly release: (entry: Live) => Promise<void>;
  readonly releases: ContainerReleases;
  readonly selection: Readonly<Record<string, string>>;
  readonly serialized: <T>(
    work: (view: ContainerStore) => Promise<T>
  ) => Promise<T>;
  readonly store: ContainerStore;
  readonly update: (
    entry: { row: ContainerRow },
    patch: RowPatch | ((current: ContainerRow) => RowPatch)
  ) => Promise<void>;
}

export function createContainerLifecycle(ctx: ContainerLifecycleContext) {
  const {
    assertNotClaimedElsewhere,
    clock,
    driver,
    holder,
    inventory,
    isStopped,
    live,
    options,
    release,
    releases,
    selection,
    serialized,
    store,
    update,
  } = ctx;

  const buildSpec = async (
    row: ContainerRow,
    input: ContainerSpecInput,
    name: string
  ): Promise<{
    readonly labels: Readonly<Record<string, string>>;
    readonly own: string;
    readonly spec: ContainerSpec;
  }> => {
    const own = await store.identity();
    const labels = Object.freeze({
      ...selection,
      [CONTAINER_ID_LABEL]: row.id,
      [CONTAINER_STORE_LABEL]: own,
    });
    const spec = resolveContainerSpec({
      ...(options.defaults === undefined ? {} : { defaults: options.defaults }),
      input,
      labels,
      ...(options.mountTargetRoot === undefined
        ? {}
        : { mountTargetRoot: options.mountTargetRoot }),
      name,
    });
    assertDriverSupports(spec, driver.capabilities);
    return { labels: spec.labels, own, spec };
  };

  const boot = async (
    entry: { row: ContainerRow },
    input: ContainerSpecInput,
    signal: AbortSignal | undefined
  ): Promise<Pick<Live, "labels" | "nativeId" | "spec" | "vm">> => {
    assertNotAborted(signal, "container start was cancelled");
    const { row } = entry;
    const requestedName = row.nativeId ?? nextNativeName(row);
    let labels: Readonly<Record<string, string>> = {};
    let own = "";
    let vm: AttachedContainer | undefined;
    let actualRef = requestedName;
    try {
      const built = await buildSpec(row, input, requestedName);
      ({ labels, own } = built);
      const { spec } = built;
      const handle = await driver.create(
        {
          containerId: row.id,
          labels,
          name: requestedName,
          spec,
        },
        signal
      );
      actualRef = handle.id;
      vm = attachContainer(handle, spec, {
        clock,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      });
      assertNotAborted(signal, "container start was cancelled");
      if (actualRef !== requestedName) {
        await update(entry, { nativeId: actualRef });
      }
      await handle.ensureDirectory(spec.workdir);
      assertNotAborted(signal, "container start was cancelled");
      await update(entry, { nativeId: actualRef, status: "running" });
      return { labels, nativeId: actualRef, spec, vm };
    } catch (error: unknown) {
      if (vm !== undefined) {
        await inventory.discardBooted(
          { labels, name: actualRef },
          row.id,
          own,
          vm
        );
      }
      const cancelled =
        error instanceof SandboxError && error.code === "cancelled";
      await update(entry, {
        status: cancelled ? "stopped" : "failed",
      }).catch(() => undefined);
      throw error;
    }
  };

  const tryReconnect = async (
    row: ContainerRow,
    input: ContainerSpecInput,
    signal: AbortSignal | undefined
  ): Promise<Live | undefined> => {
    if (
      driver.connect === undefined ||
      row.nativeId === undefined ||
      (row.status !== "running" && row.status !== "paused")
    ) {
      return undefined;
    }
    assertNotAborted(signal, "container open was cancelled");
    if (await inventory.isForeignReference(row.id, row.nativeId)) {
      throw new SandboxError(
        "invalid_contract",
        `container ${row.id} records resource ${row.nativeId}, which is owned by another record`
      );
    }
    const { labels, spec } = await buildSpec(row, input, row.nativeId);
    let resumedViaDriver = false;
    if (row.status === "paused" && driver.resumeResource !== undefined) {
      await driver.resumeResource(row.nativeId);
      resumedViaDriver = true;
    }
    const handle = await driver.connect(row.nativeId, spec, signal);
    if (handle === undefined) {
      return undefined;
    }
    if (
      row.status === "paused" &&
      !resumedViaDriver &&
      handle.resume !== undefined
    ) {
      await handle.resume();
    }
    const vm = attachContainer(handle, spec, {
      clock,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
    const eventId = globalThis.crypto.randomUUID();
    let claimed: ContainerRow;
    try {
      assertNotAborted(signal, "container open was cancelled");
      claimed = await serialized(async (view) => {
        const current = await view.get(row.id);
        if (
          current === null ||
          current.status !== row.status ||
          current.nativeId !== row.nativeId ||
          current.updatedAt !== row.updatedAt
        ) {
          throw new SandboxError(
            "invalid_transition",
            `container ${row.id} changed while reconnecting`
          );
        }
        assertNotClaimedElsewhere(current);
        const next: ContainerRow = Object.freeze({
          ...current,
          holder,
          nativeId: handle.id,
          status: "running",
          updatedAt: clock(),
        });
        if (isForeignNativeName(next.id, handle.id)) {
          throw new SandboxError(
            "invalid_contract",
            `container ${next.id} records the native name ${handle.id}, which is not one of its own`
          );
        }
        const entered = enteredEvent(current, next);
        await view.commit({
          ...(entered === undefined
            ? {}
            : {
                events: [
                  sandboxEvent(entered, eventId, next.id, next.updatedAt),
                ],
              }),
          putContainers: [next],
        });
        return next;
      });
    } catch (error: unknown) {
      await vm.disconnect().catch(() => undefined);
      throw error;
    }
    const attached: Live = {
      handles: 0,
      labels,
      nativeId: handle.id,
      row: claimed,
      spec,
      turn: Promise.resolve(),
      vm,
    };
    live.set(row.id, attached);
    inventory.claimed(handle.id, row.id);
    return attached;
  };

  const bringUp = async (
    entry: { row: ContainerRow },
    input: ContainerSpecInput,
    signal: AbortSignal | undefined
  ): Promise<Live> => {
    const booted = await boot(entry, input, signal);
    const created: Live = {
      ...booted,
      handles: 0,
      row: entry.row,
      turn: Promise.resolve(),
    };
    live.set(entry.row.id, created);
    return created;
  };

  const pauseLiveEntry = async (id: string, entry: Live): Promise<void> => {
    let releasePromise: Promise<void> | undefined;
    let pauseError: unknown;
    const run = releases.turn(id, async () => {
      await entry.turn;
      if (live.get(id) !== entry) {
        throw new SandboxError(
          "invalid_transition",
          `container ${id} was closed before it could be paused`
        );
      }
      live.delete(id);
      try {
        await pauseLiveHandle(driver, entry);
      } catch (error: unknown) {
        if (!isStopped() && entry.handles > 0 && !live.has(id)) {
          live.set(id, entry);
        } else {
          releasePromise = release(entry);
        }
        throw error;
      }
      try {
        await entry.vm.disconnect();
        await update(entry, { status: "paused" });
      } catch (error: unknown) {
        releasePromise = release(entry);
        throw error;
      }
    });
    entry.pausing = run;
    try {
      await run;
    } catch (error: unknown) {
      pauseError = error;
    } finally {
      if (entry.pausing === run) {
        entry.pausing = undefined;
      }
    }
    if (releasePromise !== undefined) {
      await releasePromise.catch(() => undefined);
    }
    if (pauseError !== undefined) {
      throw pauseError;
    }
  };

  const restartLiveEntry = async (
    id: string,
    entry: Live,
    given: ContainerSpecInput | undefined,
    signal: AbortSignal | undefined
  ): Promise<void> => {
    const assertStillLive = (): void => {
      if (live.get(id) !== entry) {
        throw new SandboxError(
          "invalid_transition",
          `container ${id} was closed before its restart finished`
        );
      }
    };
    const settleRestartFailure = async (error: unknown): Promise<void> => {
      if (live.get(id) !== entry) {
        return;
      }
      live.delete(id);
      if (entry.row.status !== "restarting") {
        return;
      }
      const cancelled =
        error instanceof SandboxError && error.code === "cancelled";
      await update(entry, {
        status: cancelled ? "stopped" : "failed",
      }).catch(() => undefined);
    };
    const run = async (): Promise<void> => {
      assertNotAborted(signal, "container restart was cancelled");
      assertStillLive();
      const input =
        given ?? parseContainerSpecInput(JSON.parse(entry.row.spec));
      await update(entry, {
        status: "restarting",
        ...(given === undefined ? {} : { spec: JSON.stringify(given) }),
      });
      try {
        await inventory.removeAttached(entry.row.id, entry, "restart");
        assertStillLive();
        await update(entry, (current) => ({
          nativeId: nextNativeName(current),
        }));
        assertStillLive();
        const booted = await boot(entry, input, signal);
        entry.vm = booted.vm;
        entry.nativeId = booted.nativeId;
        entry.labels = booted.labels;
        entry.spec = booted.spec;
        assertStillLive();
      } catch (error: unknown) {
        await settleRestartFailure(error);
        throw error;
      }
    };
    const turn = entry.turn.then(run, run);
    entry.turn = turn.catch(() => undefined);
    await turn;
  };

  return {
    bringUp,
    pauseLiveEntry,
    restartLiveEntry,
    tryReconnect,
  };
}
