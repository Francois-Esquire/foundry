import { EVENTS, eventChannel } from "@foundry/events/binding";
import { systemClock } from "@foundry/lib/time";
import {
  isProviderFailure,
  ProviderReleaseError,
  SandboxConflictError,
  SandboxError,
  SandboxNotFoundError,
} from "../errors";
import { assertNotAborted } from "../sandbox-adapter";
import type { ContainerStore } from "../store/index";
import { MemoryContainerStore } from "../store/memory";
import type { ContainerRow } from "../store/schema";
import type {
  Container,
  ContainerQuery,
  Containers,
  CreateContainersOptions,
} from "./contracts";
import {
  CONTAINER_INSTANCE_LABEL,
  CONTAINER_MANAGED_BY_LABEL,
  CONTAINER_MANAGED_BY_VALUE,
} from "./defaults";
import { enteredEvent, sandboxEvent } from "./events";
import { createInventory, nextNativeName } from "./inventory";
import {
  ACTIVE_STATUSES,
  assertOwnNativeName,
  createContainerHandle,
  createContainerLifecycle,
  filterContainerRows,
  isNoOpPatch,
  isSupersededRow,
  type Live,
  type PendingBringUp,
  type RowPatch,
} from "./lifecycle";
import { ContainerReleases, canRetryRelease } from "./releases";
import { type ContainerSpecInput, parseContainerSpecInput } from "./spec";

export function createContainers(options: CreateContainersOptions): Containers {
  const { driver } = options;
  const clock = options.clock ?? systemClock;
  const store = options.store ?? new MemoryContainerStore();
  const holder = options.holder ?? globalThis.crypto.randomUUID();
  const capabilities = Object.freeze({ ...driver.capabilities });
  const live = new Map<string, Live>();
  const pending = new Map<string, PendingBringUp>();
  const removing = new Set<string>();
  let stopped = false;
  let shutdown: Promise<void> | undefined;
  let tail: Promise<unknown> = Promise.resolve();

  const selection = Object.freeze({
    [CONTAINER_MANAGED_BY_LABEL]: CONTAINER_MANAGED_BY_VALUE,
    [CONTAINER_INSTANCE_LABEL]: options.instanceLabel,
  });

  const serialized = <T>(
    work: (view: ContainerStore) => Promise<T>
  ): Promise<T> => {
    const exclusive = (): Promise<T> =>
      store.transaction === undefined ? work(store) : store.transaction(work);
    const run = tail.then(exclusive, exclusive);
    tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  const whenIdle = (
    id: string,
    work: () => Promise<void>,
    nativeId?: string
  ): Promise<void> => {
    const opening = pending.get(id)?.promise;
    return releases.turn(id, async () => {
      await opening?.catch(() => undefined);
      const active = live.get(id);
      if (
        active === undefined ||
        (nativeId !== undefined && active.nativeId !== nativeId)
      ) {
        await work();
      }
    });
  };

  const inventory = createInventory({
    clock,
    driver,
    holder,
    markStopped: (row) => markStopped(row),
    report: options.report,
    selection,
    serialized,
    store,
    whenIdle,
  });

  const releases = new ContainerReleases(inventory.report, () => stopped);

  const rowOrThrow = async (
    id: string,
    view: ContainerStore = store
  ): Promise<ContainerRow> => {
    const row = await view.get(id);
    if (row === null) {
      throw new SandboxNotFoundError(`container ${id} does not exist`, {
        details: { containerId: id },
      });
    }
    return row;
  };

  const update = async (
    entry: { row: ContainerRow },
    patch: RowPatch | ((current: ContainerRow) => RowPatch)
  ): Promise<void> => {
    const eventId = globalThis.crypto.randomUUID();
    entry.row = await serialized(async (view) => {
      const current = await rowOrThrow(entry.row.id, view);
      assertOwnNativeName(current.id, current.nativeId);
      if (isSupersededRow(entry.row, current)) {
        return entry.row;
      }
      const applied = typeof patch === "function" ? patch(current) : patch;
      assertOwnNativeName(current.id, applied.nativeId ?? current.nativeId);
      if (isNoOpPatch(current, applied)) {
        return current;
      }
      const next: ContainerRow = Object.freeze({
        ...current,
        ...applied,
        holder,
        updatedAt: clock(),
      });
      const entered = enteredEvent(current, next);
      await view.commit({
        ...(entered === undefined
          ? {}
          : {
              events: [sandboxEvent(entered, eventId, next.id, next.updatedAt)],
            }),
        putContainers: [next],
      });
      return next;
    });
  };

  const insert = (id: string, input: ContainerSpecInput) => {
    const eventId = globalThis.crypto.randomUUID();
    return serialized(async (view): Promise<ContainerRow> => {
      if ((await view.get(id)) !== null) {
        throw new SandboxConflictError(`container ${id} already exists`, {
          details: { containerId: id },
        });
      }
      const now = clock();
      const row: ContainerRow = Object.freeze({
        createdAt: now,
        holder,
        id,
        nativeId: nextNativeName({ id, nativeId: undefined }),
        spec: JSON.stringify(input),
        status: "starting",
        updatedAt: now,
      });
      await view.commit({
        events: [sandboxEvent("sandbox.created", eventId, id, now)],
        putContainers: [row],
      });
      return row;
    });
  };

  const bringingUp = (
    id: string,
    kind: "open" | "resume" | "start",
    work: () => Promise<Live>
  ): Promise<Live> => {
    const inflight = work().finally(() => pending.delete(id));
    pending.set(id, { kind, promise: inflight });
    return inflight;
  };

  const release = (entry: Live): Promise<void> => {
    if (entry.release === undefined) {
      live.delete(entry.row.id);
      entry.release = releases.track(
        entry.row.id,
        async () => {
          await entry.turn;
          if (entry.spec.lifetime?.whenReleased === "keep") {
            await entry.vm.disconnect().catch(ProviderReleaseError.rethrow);
            return;
          }
          await inventory.removeAttached(entry.row.id, entry, "close");
          await update(entry, (current) =>
            current.nativeId === entry.row.nativeId ? { status: "stopped" } : {}
          );
        },
        () => retryRelease(entry)
      );
    }
    return entry.release();
  };

  const stopClaimed = async (
    entry: Live,
    claimed: ContainerRow
  ): Promise<void> => {
    try {
      await stopRow(claimed);
    } catch (error) {
      if (stopped || !isProviderFailure(error)) {
        inventory.claimed(entry.nativeId, entry.row.id);
      }
      throw error;
    }
  };

  const retryRelease = (entry: Live): Promise<void> => {
    const { id } = entry.row;
    return whenIdle(id, async () => {
      const row = await store.get(id);
      if (row === null) {
        return;
      }
      if (!canRetryRelease(row, holder, entry.nativeId)) {
        if (row.nativeId === entry.nativeId && row.holder !== holder) {
          inventory.claimed(entry.nativeId, id);
        }
        return;
      }
      if (entry.spec.lifetime?.whenReleased === "keep") {
        await entry.vm.disconnect().catch(ProviderReleaseError.rethrow);
        return;
      }
      const claimed = await claimForRemoval(id, row);
      if (claimed !== undefined) {
        await stopClaimed(entry, claimed);
      }
    });
  };

  const acquireHandle = async (id: string, entry: Live): Promise<Container> => {
    if (stopped) {
      if (live.get(id) === entry) {
        await release(entry);
      }
      throw new SandboxError("invalid_transition", "containers have shut down");
    }
    return createContainerHandle(entry, live, release);
  };

  const assertNotRemoving = (id: string): void => {
    if (removing.has(id)) {
      throw new SandboxError(
        "invalid_transition",
        `container ${id} is being removed`
      );
    }
  };

  const assertNotClaimedElsewhere = (row: ContainerRow): void => {
    if (row.status === "removing" && row.holder !== holder) {
      throw new SandboxError(
        "invalid_transition",
        `container ${row.id} is being removed`
      );
    }
  };

  const assertOpen = (): void => {
    if (stopped) {
      throw new SandboxError("invalid_transition", "containers have shut down");
    }
  };

  const claimForRemoval = (
    id: string,
    judged?: ContainerRow
  ): Promise<ContainerRow | undefined> =>
    serialized(async (view) => {
      const current = await view.get(id);
      if (
        current === null ||
        (judged !== undefined &&
          (current.holder !== judged.holder ||
            current.nativeId !== judged.nativeId ||
            current.status !== judged.status ||
            current.updatedAt !== judged.updatedAt))
      ) {
        return;
      }
      const claimed: ContainerRow = Object.freeze({
        ...current,
        holder,
        status: "removing",
        updatedAt: clock(),
      });
      await view.commit({ putContainers: [claimed] });
      return claimed;
    });

  const deleteHeld = (id: string): Promise<void> => {
    const eventId = globalThis.crypto.randomUUID();
    return serialized(async (view) => {
      if ((await view.get(id))?.holder === holder) {
        await view.commit({
          deleteContainers: [id],
          events: [sandboxEvent("sandbox.destroyed", eventId, id, clock())],
        });
      }
    });
  };

  const removeClaimed = async (
    row: ContainerRow,
    trackRetry: boolean
  ): Promise<{
    readonly conflicts: readonly string[];
    readonly removed: boolean;
  }> => {
    const { conflicts, stuck, unjudged } = await inventory.clearRow(row);
    if (trackRetry) {
      if (unjudged && row.nativeId !== undefined) {
        inventory.retryByName(row.nativeId, row.id);
      }
      if (stuck.length > 0) {
        await inventory.retryStuck(stuck, row.id);
      }
    }
    const removed = !unjudged && conflicts.length === 0 && stuck.length === 0;
    if (removed) {
      await deleteHeld(row.id);
    }
    return { conflicts, removed };
  };

  const markStopped = (row: ContainerRow): Promise<void> =>
    update({ row }, (current) => {
      assertNotClaimedElsewhere(current);
      return current.nativeId === row.nativeId &&
        current.holder === row.holder &&
        (ACTIVE_STATUSES.has(current.status) || current.status === "removing")
        ? { status: "stopped" }
        : {};
    });

  const stopRow = async (row: ContainerRow): Promise<void> => {
    const { id } = row;
    assertNotClaimedElsewhere(row);
    const { cause, conflicts, stuck, unjudged } = await inventory.clearRow(row);
    if (unjudged) {
      if (row.nativeId !== undefined) {
        inventory.retryByName(row.nativeId, id);
      }
      throw new SandboxError(
        "provider_failed",
        `container ${id}: its resources could not be checked; stop it again to retry`,
        { cause }
      );
    }
    if (stuck.length > 0) {
      await inventory.retryStuck(stuck, id);
    }
    if (conflicts.length > 0) {
      throw new SandboxError(
        "invalid_contract",
        `container ${id}: resources ${conflicts.join(", ")} are not provably owned by this store, so they were left alone (${conflicts.map(inventory.hint).join(", ")})`
      );
    }
    if (stuck.length > 0) {
      throw new SandboxError(
        "provider_failed",
        `container ${id}: resources ${stuck.map((each) => each.name).join(", ")} could not be removed; stop it again to retry`,
        { cause }
      );
    }
    await markStopped(row);
  };

  const lifecycle = createContainerLifecycle({
    assertNotClaimedElsewhere,
    clock,
    driver,
    holder,
    inventory,
    isStopped: () => stopped,
    live,
    options,
    release,
    releases,
    selection,
    serialized,
    store,
    update,
  });

  const containers: Containers = {
    get [EVENTS]() {
      return { channel: eventChannel(store) };
    },
    capabilities,

    async delete(id) {
      assertOpen();
      if (live.has(id) || pending.has(id)) {
        throw new SandboxError(
          "invalid_transition",
          `container ${id} is live; close every handle before removing it`
        );
      }
      assertNotRemoving(id);
      removing.add(id);
      try {
        await releases.turn(id, async () => {
          const claimed = await claimForRemoval(id);
          if (claimed === undefined) {
            throw new SandboxNotFoundError(`container ${id} does not exist`, {
              details: { containerId: id },
            });
          }
          const taken = await removeClaimed(claimed, true);
          if (taken.conflicts.length > 0) {
            throw new SandboxError(
              "invalid_contract",
              `container ${id}: resources ${taken.conflicts.join(", ")} are owned by another record; left alone`
            );
          }
          if (!taken.removed) {
            throw new SandboxError(
              "provider_failed",
              `container ${id}: resource ${String(claimed.nativeId)} could not be removed; kept to retry`
            );
          }
        });
      } finally {
        removing.delete(id);
      }
    },

    get: (id) => store.get(id),

    async list(query?: ContainerQuery) {
      const rows = await store.list();
      return query === undefined ? rows : filterContainerRows(rows, query);
    },

    async open(id, signal) {
      assertOpen();
      assertNotAborted(signal, "container open was cancelled");
      const running = live.get(id);
      if (running !== undefined) {
        return createContainerHandle(running, live, release);
      }
      let inflight = pending.get(id)?.promise;
      if (inflight === undefined) {
        assertNotRemoving(id);
        inflight = bringingUp(id, "open", async () => {
          await releases.settled(id);
          assertNotAborted(signal, "container open was cancelled");
          const existing = await rowOrThrow(id);
          assertNotClaimedElsewhere(existing);
          const parsed = parseContainerSpecInput(JSON.parse(existing.spec));
          const reconnected = await lifecycle.tryReconnect(
            existing,
            parsed,
            signal
          );
          if (reconnected !== undefined) {
            return reconnected;
          }
          let previous: string | undefined;
          const row = await serialized(async (view) => {
            const current = await rowOrThrow(id, view);
            assertNotClaimedElsewhere(current);
            previous = current.nativeId;
            const claimed: ContainerRow = Object.freeze({
              ...current,
              holder,
              nativeId: nextNativeName(current),
              status: "starting",
              updatedAt: clock(),
            });
            await view.commit({ putContainers: [claimed] });
            return claimed;
          });
          if (previous !== undefined) {
            await inventory.removeSuperseded(previous, id);
          }
          return lifecycle.bringUp({ row }, parsed, signal);
        });
      }
      return acquireHandle(id, await inflight);
    },

    async pause(id) {
      assertOpen();
      const canPause =
        driver.capabilities?.pause === true ||
        driver.pauseResource !== undefined ||
        live.get(id)?.vm.handle.pause !== undefined;
      if (!canPause) {
        throw new SandboxError(
          "unsupported",
          "driver does not support pausing containers"
        );
      }
      const entry = live.get(id);
      if (entry !== undefined) {
        await lifecycle.pauseLiveEntry(id, entry);
        return;
      }
      await releases.turn(id, async () => {
        const row = await rowOrThrow(id);
        assertNotClaimedElsewhere(row);
        if (row.status !== "running" || row.nativeId === undefined) {
          throw new SandboxError(
            "invalid_transition",
            `container ${id} is ${row.status} and cannot be paused`
          );
        }
        if (driver.pauseResource === undefined) {
          throw new SandboxError(
            "unsupported",
            "driver does not support pausing detached containers"
          );
        }
        await driver.pauseResource(row.nativeId);
        await update({ row }, { status: "paused" });
      });
    },

    async recover(left, signal) {
      assertOpen();
      const removed: string[] = [];
      const kept: string[] = [];
      const conflicts: string[] = [];
      for (const row of await store.list()) {
        assertNotAborted(signal, "container recovery was cancelled");
        const { id } = row;
        if (
          live.has(id) ||
          pending.has(id) ||
          removing.has(id) ||
          !(await left(row))
        ) {
          continue;
        }
        removing.add(id);
        try {
          await releases.turn(id, async () => {
            const claimed = await claimForRemoval(id, row);
            if (claimed !== undefined) {
              const taken = await removeClaimed(claimed, false);
              (taken.removed ? removed : kept).push(id);
              conflicts.push(...taken.conflicts);
            }
          });
        } finally {
          removing.delete(id);
        }
      }
      const swept = await containers.sweep(signal);
      return Object.freeze({
        conflicts: Object.freeze(conflicts),
        kept: Object.freeze(kept),
        passedOver: swept.passedOver,
        removed: Object.freeze(removed),
        swept: Object.freeze([...swept]),
      });
    },

    async restart(id, spec, signal) {
      assertOpen();
      assertNotAborted(signal, "container restart was cancelled");
      const entry = live.get(id);
      if (entry === undefined) {
        assertNotRemoving(id);
        const given =
          spec === undefined ? undefined : parseContainerSpecInput(spec);
        const recorded =
          given === undefined ? undefined : JSON.stringify(given);
        await releases.turn(id, async () => {
          assertNotAborted(signal, "container restart was cancelled");
          const liveNow = live.get(id);
          if (liveNow !== undefined) {
            await lifecycle.restartLiveEntry(id, liveNow, given, signal);
            return;
          }
          const row = await rowOrThrow(id);
          assertNotClaimedElsewhere(row);
          if (recorded !== undefined) {
            await update({ row }, (current) => {
              assertNotClaimedElsewhere(current);
              const changed = recorded !== current.spec;
              const needsReplacement =
                changed &&
                (current.status === "running" || current.status === "paused");
              return {
                spec: recorded,
                ...(needsReplacement ? { status: "restarting" as const } : {}),
              };
            });
          }
        });
        return;
      }
      const given =
        spec === undefined ? undefined : parseContainerSpecInput(spec);
      await lifecycle.restartLiveEntry(id, entry, given, signal);
    },

    async resume(id, signal) {
      assertOpen();
      assertNotAborted(signal, "container resume was cancelled");
      if (driver.connect === undefined) {
        throw new SandboxError(
          "unsupported",
          "driver does not support resuming paused containers"
        );
      }
      const running = live.get(id);
      if (running !== undefined) {
        throw new SandboxError(
          "invalid_transition",
          `container ${id} is running, not paused`
        );
      }
      const existingPending = pending.get(id);
      if (existingPending !== undefined && existingPending.kind !== "resume") {
        throw new SandboxError(
          "invalid_transition",
          `container ${id} is starting, not paused`
        );
      }
      let inflight = existingPending?.promise;
      if (inflight === undefined) {
        assertNotRemoving(id);
        inflight = bringingUp(id, "resume", async () => {
          await releases.settled(id);
          assertNotAborted(signal, "container resume was cancelled");
          const existing = await rowOrThrow(id);
          if (existing.status !== "paused") {
            throw new SandboxError(
              "invalid_transition",
              `container ${id} is ${existing.status}, not paused`
            );
          }
          assertNotClaimedElsewhere(existing);
          const parsed = parseContainerSpecInput(JSON.parse(existing.spec));
          const reconnected = await lifecycle.tryReconnect(
            existing,
            parsed,
            signal
          );
          if (reconnected === undefined) {
            throw new SandboxError(
              "provider_failed",
              `paused container ${id} could not be reattached`
            );
          }
          return reconnected;
        });
      }
      return acquireHandle(id, await inflight);
    },

    shutdown() {
      stopped = true;
      shutdown ??= (async () => {
        await Promise.allSettled([
          ...[...pending.values()].map((entry) => entry.promise),
          ...releases.turns,
        ]);
        const closed = await Promise.allSettled(
          [...live.values()].map(release)
        );
        const remainingTurns = await Promise.allSettled([...releases.turns]);
        const cleanup = await releases.drain();
        await inventory.retryAtShutdown();
        const failed = [...cleanup, ...closed, ...remainingTurns].find(
          (result) => result.status === "rejected"
        );
        if (failed !== undefined) {
          throw failed.reason;
        }
      })().finally(() => {
        shutdown = undefined;
      });
      return shutdown;
    },

    async start(spec, signal) {
      assertOpen();
      assertNotAborted(signal, "container start was cancelled");
      const input = parseContainerSpecInput(spec);
      const id = globalThis.crypto.randomUUID();
      const booted = await bringingUp(id, "start", async () => {
        assertNotAborted(signal, "container start was cancelled");
        const row = await insert(id, input);
        return await lifecycle.bringUp({ row }, input, signal);
      });
      return acquireHandle(id, booted);
    },

    async stop(id) {
      assertOpen();
      if (live.has(id) || pending.has(id)) {
        throw new SandboxError(
          "invalid_transition",
          `container ${id} is live; close every handle before stopping it`
        );
      }
      assertNotRemoving(id);
      await releases.turn(id, async () => stopRow(await rowOrThrow(id)));
    },

    async sweep(signal) {
      assertOpen();
      return await inventory.sweep(signal);
    },
    ...(driver.validateMounts === undefined
      ? {}
      : {
          async validateMounts(mounts) {
            assertOpen();
            await driver.validateMounts?.(mounts);
          },
        }),
  };
  Object.defineProperty(containers, EVENTS, { enumerable: false });
  return Object.freeze(containers);
}
