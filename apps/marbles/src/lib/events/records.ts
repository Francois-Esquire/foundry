import { ownedWrite } from "@foundry/lib/plain-json";
import type { TaskStore, TaskStoreWrite } from "@foundry/tasks";
import { MemoryTaskStore, scopedTaskStore } from "@foundry/tasks/store/memory";
import type { MarblesEvent, RawEvent } from "~/lib/events/source";
import {
  assertEventScope,
  sourceKey,
  TASKS,
  toMarblesEvent,
} from "~/lib/events/source";
import type { DeliveryRecord, DeliveryStore } from "~/lib/events/store";
import { MemoryDeliveryStore } from "~/lib/events/store";
import { EmitListeners, RecordsGate } from "./records-gate";

export interface WorkspaceRecords extends DeliveryLease {
  close(): Promise<void>;
  readonly deliveries: DeliveryStore;
  record?(source: string, events: readonly RawEvent[]): Promise<void>;
  readonly taskStore: TaskStore;
  watch(listener: () => void): () => void;
}

export interface DeliveryLease {
  claimDelivery(): Promise<string | undefined>;
  releaseDelivery(): Promise<void>;
}

interface MemoryHub {
  readonly deliveryOwners: Map<string, string>;
  readonly listeners: Map<string, EmitListeners>;
  readonly store: MemoryDeliveryStore;
}

function owning(
  write: TaskStoreWrite,
  work: (owned: TaskStoreWrite) => Promise<void>
): Promise<void> {
  let owned: TaskStoreWrite;
  try {
    owned = ownedWrite(write);
  } catch (error) {
    return Promise.reject(error);
  }
  return work(owned);
}

const TASKS_KEY = sourceKey(TASKS) ?? "tasks";
const hubsByStore = new WeakMap<MemoryTaskStore, MemoryHub>();

function hubOf(backing: MemoryTaskStore): MemoryHub {
  let hub = hubsByStore.get(backing);
  if (hub === undefined) {
    hub = {
      deliveryOwners: new Map(),
      listeners: new Map(),
      store: new MemoryDeliveryStore(),
    };
    hubsByStore.set(backing, hub);
  }
  return hub;
}

function listenersOf(hub: MemoryHub, scope: string): EmitListeners {
  let listeners = hub.listeners.get(scope);
  if (listeners === undefined) {
    listeners = new EmitListeners();
    hub.listeners.set(scope, listeners);
  }
  return listeners;
}

export interface MemoryWorkspaceRecordsOptions {
  readonly scope: string;
  readonly store?: MemoryTaskStore;
}

export class MemoryWorkspaceRecords implements WorkspaceRecords {
  readonly taskStore: TaskStore;
  readonly deliveries: DeliveryStore;
  readonly #gate = new RecordsGate();
  readonly #hub: MemoryHub;
  readonly #listeners: EmitListeners;
  readonly #owner = crypto.randomUUID();
  readonly #scope: string;

  constructor(options: MemoryWorkspaceRecordsOptions) {
    const { scope } = options;
    assertEventScope(scope);
    this.#scope = scope;
    const backing = options.store ?? new MemoryTaskStore();
    const store = scopedTaskStore(backing, scope);
    const hub = hubOf(backing);
    this.#hub = hub;
    this.#listeners = listenersOf(hub, scope);
    this.deliveries = gated(
      hub.store.forScope(scope, (receiver) => {
        hub.listeners.get(receiver)?.emit();
      }),
      this.#gate
    );
    interface PendingBatch {
      readonly events: readonly MarblesEvent[];
      readonly recordedAt: number;
      readonly targetScope: string;
    }
    const collect =
      (into: PendingBatch[]) =>
      (committed: TaskStoreWrite, targetScope: string): void => {
        const events = committed.events ?? [];
        if (events.length === 0) {
          return;
        }
        const prepared = events.map((raw) => toMarblesEvent(raw, targetScope));
        into.push({
          events: prepared,
          recordedAt: Date.now(),
          targetScope,
        });
      };
    const settle = (entries: readonly PendingBatch[]) => {
      for (const { events, recordedAt, targetScope } of entries) {
        const woken = hub.store.record(
          TASKS_KEY,
          events,
          [targetScope],
          recordedAt
        );
        for (const receiver of woken) {
          hub.listeners.get(receiver)?.emit();
        }
      }
    };
    this.taskStore = {
      children: (parentId) => this.#gate.run(() => store.children(parentId)),
      commit: (write) =>
        owning(write, (owned) =>
          this.#gate.run(async () => {
            const entries: PendingBatch[] = [];
            await scopedTaskStore(backing, scope, {
              onCommit: collect(entries),
            }).commit(owned);
            settle(entries);
          })
        ),
      dependenciesOf: (ids) => this.#gate.run(() => store.dependenciesOf(ids)),
      get: (id) => this.#gate.run(() => store.get(id)),
      list: (query) => this.#gate.run(() => store.list(query)),
      listDependencies: (targetScope) =>
        this.#gate.run(() => store.listDependencies(targetScope)),
      scope,
      transaction: (work) =>
        this.#gate.run(async () => {
          const entries: PendingBatch[] = [];
          const result = await backing.transaction((view) => {
            const scopedView = scopedTaskStore(view, scope);
            return work({
              children: (parentId) => scopedView.children(parentId),
              commit: (write) =>
                owning(write, (owned) =>
                  scopedTaskStore(view, scope, {
                    onCommit: collect(entries),
                  }).commit(owned)
                ),
              dependenciesOf: (ids) => scopedView.dependenciesOf(ids),
              get: (id) => scopedView.get(id),
              list: (query) => scopedView.list(query),
              listDependencies: (targetScope) =>
                scopedView.listDependencies(targetScope),
              scope,
            });
          });
          settle(entries);
          return result;
        }),
    };
  }

  claimDelivery(): Promise<string | undefined> {
    return this.#gate.run(() => {
      const holder = this.#hub.deliveryOwners.get(this.#scope);
      if (holder !== undefined && holder !== this.#owner) {
        return Promise.resolve("another engine in this process");
      }
      this.#hub.deliveryOwners.set(this.#scope, this.#owner);
      return Promise.resolve(undefined);
    });
  }

  async close(): Promise<void> {
    await this.#gate.close();
    this.#release();
  }

  releaseDelivery(): Promise<void> {
    return this.#gate.run(() => {
      this.#release();
      return Promise.resolve();
    });
  }

  #release(): void {
    if (this.#hub.deliveryOwners.get(this.#scope) === this.#owner) {
      this.#hub.deliveryOwners.delete(this.#scope);
    }
  }

  records(): readonly DeliveryRecord[] {
    return this.#hub.store
      .records()
      .filter((r) => r.receivers.includes(this.#scope));
  }

  record(source: string, events: readonly RawEvent[]): Promise<void> {
    if (events.length === 0) {
      return Promise.resolve();
    }
    return this.#gate.run(() => {
      const prepared = events.map((raw) => toMarblesEvent(raw, this.#scope));
      const woken = this.#hub.store.record(
        source,
        prepared,
        [this.#scope],
        Date.now()
      );
      for (const receiver of woken) {
        this.#hub.listeners.get(receiver)?.emit();
      }
      return Promise.resolve();
    });
  }

  watch(listener: () => void): () => void {
    return this.#listeners.add(listener);
  }
}

function gated(store: DeliveryStore, gate: RecordsGate): DeliveryStore {
  return {
    addReceiver: (target, receiver, now) =>
      gate.run(() => store.addReceiver(target, receiver, now)),
    claimNext: (key, now) => gate.run(() => store.claimNext(key, now)),
    failed: () => gate.run(() => store.failed()),
    observers: () => gate.run(() => store.observers()),
    pruneFailed: (before, now) =>
      gate.run(() => store.pruneFailed(before, now)),
    recordOutcome: (key, target, outcome, now) =>
      gate.run(() => store.recordOutcome(key, target, outcome, now)),
    releaseClaim: (key, target, attempts, now) =>
      gate.run(() => store.releaseClaim(key, target, attempts, now)),
    syncObservers: (declared, now) =>
      gate.run(() => store.syncObservers(declared, now)),
  };
}
