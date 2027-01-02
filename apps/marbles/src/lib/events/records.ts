import { Events } from "@foundry/events";
import { MemoryEventStore } from "@foundry/events/store/memory";
import type { TaskStore } from "@foundry/tasks";
import { MemoryTaskStore, scopedTaskStore } from "@foundry/tasks/store/memory";
import type { MarblesEvent, RawEvent } from "~/lib/events/source";
import { assertEventScope, toMarblesEvent } from "~/lib/events/source";
import type { DeliveryStore } from "~/lib/events/store";
import { DEFAULT_LEASE_TTL_MS, MemoryDeliveryStore } from "~/lib/events/store";
import { EmitListeners, RecordsGate } from "./records-gate";

export interface WorkspaceRecords extends DeliveryLease {
  close(): Promise<void>;
  readonly deliveries: DeliveryStore;
  record?(source: string, events: readonly RawEvent[]): Promise<void>;
  readonly taskStore: TaskStore;
  watch(listener: () => void): () => void;
}

export interface DeliveryLease {
  claimDelivery(now?: number, ttlMs?: number): Promise<string | undefined>;
  releaseDelivery(): Promise<void>;
  renewDelivery?(now?: number, ttlMs?: number): Promise<boolean>;
}

interface MemoryHub {
  readonly bindings: Map<string, Events>;
  readonly listeners: Map<string, EmitListeners>;
  readonly store: MemoryDeliveryStore;
}

const hubsByStore = new WeakMap<MemoryTaskStore, MemoryHub>();

function hubOf(backing: MemoryTaskStore): MemoryHub {
  let hub = hubsByStore.get(backing);
  if (hub === undefined) {
    hub = {
      bindings: new Map(),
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
  readonly #rawDeliveries: DeliveryStore;
  readonly #scope: string;

  constructor(options: MemoryWorkspaceRecordsOptions) {
    const { scope } = options;
    assertEventScope(scope);
    this.#scope = scope;
    const backing = options.store ?? new MemoryTaskStore();
    const hub = hubOf(backing);
    this.#hub = hub;
    this.#listeners = listenersOf(hub, scope);
    const onWake = (receiver: string) => hub.listeners.get(receiver)?.emit();
    let events = hub.bindings.get(scope);
    if (!events) {
      events = new Events({
        store: new MemoryEventStore({ memory: hub.store, onWake, scope }),
      });
      hub.bindings.set(scope, events);
    }
    const store = scopedTaskStore(backing, scope, { events });
    const rawDeliveries = hub.store.forScope(scope, onWake);
    this.#rawDeliveries = rawDeliveries;
    this.deliveries = gateDeliveryStore(rawDeliveries, this.#gate);
    this.taskStore = {
      children: (parentId) => this.#gate.run(() => store.children(parentId)),
      commit: (write) => this.#gate.run(() => store.commit(write)),
      dependenciesOf: (ids) => this.#gate.run(() => store.dependenciesOf(ids)),
      get: (id) => this.#gate.run(() => store.get(id)),
      list: (query) => this.#gate.run(() => store.list(query)),
      listDependencies: (targetScope) =>
        this.#gate.run(() => store.listDependencies(targetScope)),
      scope,
      transaction: (work) => this.#gate.run(() => store.transaction(work)),
    };
  }

  async claimDelivery(
    now = Date.now(),
    ttlMs = DEFAULT_LEASE_TTL_MS
  ): Promise<string | undefined> {
    const result = await this.deliveries.claimLease(now, ttlMs);
    return result.kind === "claimed" ? undefined : result.holder;
  }

  async renewDelivery(
    now = Date.now(),
    ttlMs = DEFAULT_LEASE_TTL_MS
  ): Promise<boolean> {
    return (await this.deliveries.renewLease(now, ttlMs)) !== null;
  }

  async close(): Promise<void> {
    await this.#gate.close();
    await this.#rawDeliveries.releaseLease();
  }

  releaseDelivery(): Promise<void> {
    return this.deliveries.releaseLease();
  }

  events(): readonly MarblesEvent[] {
    return this.#hub.store.events(this.#scope);
  }

  async record(source: string, events: readonly RawEvent[]): Promise<void> {
    if (events.length === 0) {
      return;
    }
    const prepared = events.map((raw) => toMarblesEvent(raw, this.#scope));
    await this.deliveries.record(source, prepared, [this.#scope], Date.now());
  }

  watch(listener: () => void): () => void {
    return this.#listeners.add(listener);
  }
}

function gateDeliveryStore(
  store: DeliveryStore,
  gate: RecordsGate
): DeliveryStore {
  return {
    addReceiver: (target, receiver, now) =>
      gate.run(() => store.addReceiver(target, receiver, now)),
    claimLease: (now, ttlMs) => gate.run(() => store.claimLease(now, ttlMs)),
    claimNext: (key, now) => gate.run(() => store.claimNext(key, now)),
    failed: () => gate.run(() => store.failed()),
    observers: () => gate.run(() => store.observers()),
    pruneFailed: (before, now) =>
      gate.run(() => store.pruneFailed(before, now)),
    record: (source, events, receivers, recordedAt) =>
      gate.run(() => store.record(source, events, receivers, recordedAt)),
    recordOutcome: (key, target, outcome, now) =>
      gate.run(() => store.recordOutcome(key, target, outcome, now)),
    releaseClaim: (key, target, attempts, now) =>
      gate.run(() => store.releaseClaim(key, target, attempts, now)),
    releaseLease: () => gate.run(() => store.releaseLease()),
    renewLease: (now, ttlMs) => gate.run(() => store.renewLease(now, ttlMs)),
    status: () => gate.run(() => store.status()),
    syncObservers: (declared, now) =>
      gate.run(() => store.syncObservers(declared, now)),
  };
}
