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

export interface Slot {
  cancelling?: { readonly reason: string | undefined };
  cancelWaiters: number;
  readonly done: Deferred.Deferred<void>;
  readonly fiber: Fiber.Fiber<void>;
  readonly lease: Lease;
  readonly pool: PoolName;
  releasing?: boolean;
  settled?: boolean;
}

interface Admission {
  paused: boolean;
  retiring: boolean;
}

export class Capacity {
  readonly admission: Admission = { paused: false, retiring: false };
  readonly pools = new Map<PoolName, ConcurrencyPool>();
  readonly slots = new Map<RunId, Slot>();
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

  releaseSlot(runId: RunId, expectedFiber?: Fiber.Fiber<void>): void {
    const slot = this.slots.get(runId);
    if (
      slot === undefined ||
      (expectedFiber !== undefined && slot.fiber !== expectedFiber)
    ) {
      return;
    }
    this.slots.delete(runId);
    Deferred.doneUnsafe(slot.done, Exit.void);
  }

  activeIn(name: PoolName): number {
    return [...this.slots.values()].filter(
      (slot) => slot.pool === name && slot.settled !== true
    ).length;
  }

  hasRoom(name: PoolName, storeActiveIds?: ReadonlySet<RunId>): boolean {
    const pool = this.poolOf(name);
    if (this.admission.paused || pool.state !== "active") {
      return false;
    }
    let count = storeActiveIds?.size ?? 0;
    for (const [runId, slot] of this.slots) {
      if (
        slot.pool === pool.name &&
        slot.settled !== true &&
        !storeActiveIds?.has(runId)
      ) {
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
        ...[...this.slots.values()]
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
