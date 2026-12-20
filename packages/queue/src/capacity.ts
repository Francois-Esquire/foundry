import { sameInstance } from "@foundry/lib/instance-identity";
import { Deferred, Exit, type Fiber } from "effect";
import type {
  ConcurrencyPool,
  Lease,
  PoolName,
  PoolStats,
  QueueOwner,
  Run,
  RunId,
} from "./domain";
import { sameLease } from "./transitions";

export interface Slot {
  cancelling?: { readonly reason: string | undefined };
  cancelWaiters: number;
  readonly done: Deferred.Deferred<void>;
  readonly fiber: Fiber.Fiber<void>;
  readonly lease: Lease;
  readonly pool: PoolName;
  releasing?: boolean;
  readonly runId: RunId;
  settled?: boolean;
}

interface Admission {
  paused: boolean;
  retiring: boolean;
}

export class Capacity {
  readonly admission: Admission = { paused: false, retiring: false };
  readonly pools = new Map<PoolName, ConcurrencyPool>();
  readonly slots = new Set<Slot>();
  readonly waiting = new Map<PoolName, number>();
  readonly #defaultLimit: number;
  readonly #self: QueueOwner;

  constructor(defaultLimit: number, self: QueueOwner) {
    this.#defaultLimit = defaultLimit;
    this.#self = self;
  }

  poolOf(name: PoolName): ConcurrencyPool {
    return (
      this.pools.get(name) ?? {
        limit: this.#defaultLimit,
        name,
        state: "active",
      }
    );
  }

  addSlot(slot: Slot): void {
    this.slots.add(slot);
  }

  slotForLease(runId: RunId, lease: Lease): Slot | undefined {
    for (const slot of this.slots) {
      if (slot.runId === runId && sameLease(slot.lease, lease)) {
        return slot;
      }
    }
    return undefined;
  }

  slotsForRun(runId: RunId): Slot[] {
    const found: Slot[] = [];
    for (const slot of this.slots) {
      if (slot.runId === runId) {
        found.push(slot);
      }
    }
    return found;
  }

  unsettledSlotForRun(runId: RunId): Slot | undefined {
    for (const slot of this.slots) {
      if (slot.runId === runId && slot.settled !== true) {
        return slot;
      }
    }
    return undefined;
  }

  isCancellingRun(runId: RunId): boolean {
    for (const slot of this.slots) {
      if (
        slot.runId === runId &&
        slot.cancelling !== undefined &&
        slot.settled !== true
      ) {
        return true;
      }
    }
    return false;
  }

  hasSlotForRun(runId: RunId): boolean {
    for (const slot of this.slots) {
      if (slot.runId === runId) {
        return true;
      }
    }
    return false;
  }

  hasActiveSlot(runId: RunId): boolean {
    for (const slot of this.slots) {
      if (
        slot.runId === runId &&
        slot.cancelling === undefined &&
        slot.releasing !== true &&
        slot.settled !== true
      ) {
        return true;
      }
    }
    return false;
  }

  releaseSlot(slot: Slot): void {
    if (!this.slots.delete(slot)) {
      return;
    }
    Deferred.doneUnsafe(slot.done, Exit.void);
  }

  activeIn(name: PoolName): number {
    return [...this.slots].filter(
      (slot) => slot.pool === name && slot.settled !== true
    ).length;
  }

  hasRoom(name: PoolName, storeActive?: ReadonlyMap<RunId, Lease>): boolean {
    const pool = this.poolOf(name);
    if (this.admission.paused || pool.state !== "active") {
      return false;
    }
    let count = storeActive?.size ?? 0;
    for (const slot of this.slots) {
      if (slot.pool !== pool.name || slot.settled === true) {
        continue;
      }
      const activeLease = storeActive?.get(slot.runId);
      if (activeLease === undefined || !sameLease(activeLease, slot.lease)) {
        count += 1;
      }
    }
    return count < pool.limit;
  }

  owns(run: Run): boolean {
    if (run.state.kind !== "queued") {
      return false;
    }
    if (this.admission.retiring) {
      return run.state.owner?.instanceId === this.#self.instanceId;
    }
    return this.ownedBySelf(run) || run.state.owner === undefined;
  }

  ownedBySelf(run: Run): boolean {
    return (
      run.state.kind === "queued" &&
      run.state.owner !== undefined &&
      sameInstance(run.state.owner, this.#self)
    );
  }

  stats(): readonly PoolStats[] {
    return [
      ...new Set([
        ...this.pools.keys(),
        ...this.waiting.keys(),
        ...[...this.slots]
          .filter((slot) => slot.settled !== true)
          .map((slot) => slot.pool),
      ]),
    ].map((name) => ({
      ...this.poolOf(name),
      active: this.activeIn(name),
      waiting: this.waiting.get(name) ?? 0,
    }));
  }
}
