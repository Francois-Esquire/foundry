import type { EventRecord, EventRecordData } from "../source";

export const ABANDONED_DELIVERY_ERROR =
  "the deliverer stopped while the handler was running";
export const DEFAULT_LEASE_TTL_MS = 30_000;

export interface ObserverKey {
  readonly name: string;
  readonly source: string;
}
export interface ObserverDeclaration extends ObserverKey {
  readonly types: readonly string[] | null;
}
export interface PersistedObserver extends ObserverDeclaration {
  readonly scope: string;
}
export type ObserverDeliveryStatus =
  | "pending"
  | "running"
  | "retry"
  | "succeeded"
  | "failed";
export interface FailedDelivery {
  readonly attempts: number;
  readonly eventId: string;
  readonly eventType: string;
  readonly failedAt: number;
  readonly lastError: string;
  readonly observer: string;
  readonly scope: string;
  readonly source: string;
}
export interface ObserverSummary {
  readonly failed: number;
  readonly name: string;
  readonly pending: number;
  readonly source: string;
  readonly types: readonly string[] | null;
}
export interface ObserverStatus {
  readonly failedDeliveries: readonly FailedDelivery[];
  readonly observers: readonly ObserverSummary[];
}
export interface Lease {
  readonly claimedAt: number;
  readonly expiresAt: number;
  readonly leaseId: string;
  readonly ownerId: string;
}
export type LeaseResult =
  | { readonly kind: "claimed"; readonly lease: Lease }
  | {
      readonly expiresAt: number;
      readonly holder: string;
      readonly kind: "held";
    };
export type ClaimResult =
  | {
      readonly attempts: number;
      readonly event: EventRecord;
      readonly id: string;
      readonly kind: "claimed";
      readonly scope: string;
    }
  | { readonly kind: "idle"; readonly nextRetryAt: number | null }
  | { readonly kind: "unclaimed" };
export type OutcomeInput =
  | { readonly kind: "succeeded" }
  | { readonly error: string; readonly kind: "retry"; readonly retryAt: number }
  | {
      readonly error: string;
      readonly failedAt: number;
      readonly kind: "failed";
    };
export interface DeliveryTarget {
  readonly id: string;
  readonly scope: string;
}
export interface DeliveryStore {
  addReceiver(
    target: DeliveryTarget,
    receiver: string,
    now: number
  ): Promise<boolean>;
  claimLease(now: number, ttlMs: number): Promise<LeaseResult>;
  claimNext(key: ObserverKey, now: number): Promise<ClaimResult>;
  failed(): Promise<readonly FailedDelivery[]>;
  observers(): Promise<readonly PersistedObserver[]>;
  pruneFailed(before: number, now?: number): Promise<number>;
  record(
    source: string,
    events: readonly EventRecord[],
    receivers: readonly string[],
    recordedAt: number
  ): Promise<readonly string[]>;
  recordOutcome(
    key: ObserverKey,
    target: DeliveryTarget,
    outcome: OutcomeInput,
    now: number
  ): Promise<boolean>;
  releaseClaim(
    key: ObserverKey,
    target: DeliveryTarget,
    attempts: number,
    now: number
  ): Promise<boolean>;
  releaseLease(): Promise<void>;
  renewLease(now: number, ttlMs: number): Promise<Lease | null>;
  status(): Promise<ObserverStatus>;
  syncObservers(
    declared: readonly ObserverDeclaration[],
    now: number,
    recover?: boolean,
    incremental?: boolean
  ): Promise<boolean>;
}

interface StoredEvent {
  readonly data: EventRecordData;
  failedAt: number | null;
  readonly id: string;
  readonly recordedAt: number;
  readonly scope: string;
  readonly sequence: number;
  readonly source: string;
  readonly timestamp: string;
  readonly type: string;
}

interface StoredReceiver {
  readonly eventId: string;
  readonly eventScope: string;
  readonly receivedAt: number | null;
  readonly scope: string;
  state: "unassigned" | "assigned" | "accepted";
}

interface StoredDelivery {
  attempts: number;
  readonly eventId: string;
  readonly eventScope: string;
  failedAt: number | null;
  lastError: string | null;
  readonly observer: string;
  retryAt: number | null;
  readonly scope: string;
  readonly source: string;
  status: ObserverDeliveryStatus;
}

export interface MemoryScopeOptions {
  readonly onWake?: ((receiver: string) => void) | undefined;
  readonly ownerId?: string | undefined;
}

const isTerminal = (status: ObserverDeliveryStatus): boolean =>
  status === "succeeded" || status === "failed";

const isDue = (delivery: StoredDelivery, now: number): boolean =>
  delivery.status === "pending" ||
  (delivery.status === "retry" && (delivery.retryAt ?? 0) <= now);

const byObserverKey = (a: ObserverKey, b: ObserverKey): number =>
  a.source.localeCompare(b.source) || a.name.localeCompare(b.name);

const byFailedDelivery = (a: FailedDelivery, b: FailedDelivery): number =>
  b.failedAt - a.failedAt ||
  a.source.localeCompare(b.source) ||
  a.observer.localeCompare(b.observer) ||
  a.eventId.localeCompare(b.eventId);

const eventKey = (scope: string, id: string): string =>
  JSON.stringify([scope, id]);

const receiverKey = (
  eventScope: string,
  eventId: string,
  scope: string
): string => JSON.stringify([eventScope, eventId, scope]);

const deliveryKey = (
  eventScope: string,
  eventId: string,
  scope: string,
  observer: string
): string => JSON.stringify([eventScope, eventId, scope, observer]);

const observerKey = (scope: string, source: string, name: string): string =>
  JSON.stringify([scope, source, name]);

export const matchesObserver = (
  observer: ObserverDeclaration,
  source: string,
  eventType: string
): boolean =>
  observer.source === source &&
  (observer.types === null || observer.types.includes(eventType));

function assertLeaseTtl(ttlMs: number): void {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError("leaseTtlMs must be a positive finite number");
  }
}

function toEvent(stored: StoredEvent): EventRecord {
  return {
    data: structuredClone(stored.data),
    id: stored.id,
    scope: stored.scope,
    timestamp: stored.timestamp,
    type: stored.type,
  };
}

export class MemoryDeliveryStore {
  readonly #events = new Map<string, StoredEvent>();
  readonly #receivers = new Map<string, StoredReceiver>();
  readonly #deliveries = new Map<string, StoredDelivery>();
  readonly #observers = new Map<string, PersistedObserver>();
  readonly #syncedScopes = new Map<string, boolean>();
  readonly #leases = new Map<string, Lease>();
  #sequence = 0;

  #observersByReceiver(
    source: string,
    uniqueReceivers: readonly string[]
  ): Map<string, PersistedObserver[]> {
    const byReceiver = new Map<string, PersistedObserver[]>();
    for (const observer of this.#observers.values()) {
      if (
        observer.source !== source ||
        !uniqueReceivers.includes(observer.scope)
      ) {
        continue;
      }
      const list = byReceiver.get(observer.scope) ?? [];
      list.push(observer);
      byReceiver.set(observer.scope, list);
    }
    return byReceiver;
  }

  #matchEventReceivers(
    byReceiver: ReadonlyMap<string, readonly PersistedObserver[]>,
    uniqueReceivers: readonly string[],
    source: string,
    eventType: string
  ): Map<string, PersistedObserver[]> {
    const matched = new Map<string, PersistedObserver[]>();
    for (const receiver of uniqueReceivers) {
      const list = (byReceiver.get(receiver) ?? []).filter((observer) =>
        matchesObserver(observer, source, eventType)
      );
      if (list.length > 0) {
        matched.set(receiver, list);
      }
    }
    return matched;
  }

  #storeRecordedEvent(
    source: string,
    cloned: EventRecord,
    uniqueReceivers: readonly string[],
    matched: ReadonlyMap<string, readonly PersistedObserver[]>,
    recordedAt: number,
    woken: Set<string>
  ): void {
    this.#sequence += 1;
    this.#events.set(eventKey(cloned.scope, cloned.id), {
      data: cloned.data,
      failedAt: null,
      id: cloned.id,
      recordedAt,
      scope: cloned.scope,
      sequence: this.#sequence,
      source,
      timestamp: cloned.timestamp,
      type: cloned.type,
    });
    for (const receiver of uniqueReceivers) {
      const list = matched.get(receiver);
      this.#receivers.set(receiverKey(cloned.scope, cloned.id, receiver), {
        eventId: cloned.id,
        eventScope: cloned.scope,
        receivedAt: null,
        scope: receiver,
        state: list === undefined ? "accepted" : "assigned",
      });
      if (list === undefined) {
        continue;
      }
      woken.add(receiver);
      for (const observer of list) {
        this.#deliveries.set(
          deliveryKey(cloned.scope, cloned.id, receiver, observer.name),
          {
            attempts: 0,
            eventId: cloned.id,
            eventScope: cloned.scope,
            failedAt: null,
            lastError: null,
            observer: observer.name,
            retryAt: null,
            scope: receiver,
            source,
            status: "pending",
          }
        );
      }
    }
  }

  assertAvailable(events: readonly EventRecord[]): void {
    const keys = new Set<string>();
    for (const event of events) {
      const key = eventKey(event.scope, event.id);
      if (keys.has(key) || this.#events.has(key)) {
        throw new Error("Duplicate event identity");
      }
      keys.add(key);
    }
  }

  record(
    source: string,
    events: readonly EventRecord[],
    receivers: readonly string[],
    recordedAt: number
  ): readonly string[] {
    if (events.length === 0 || receivers.length === 0) {
      return [];
    }
    const unique = [...new Set(receivers)];
    const byReceiver = this.#observersByReceiver(source, unique);
    if (byReceiver.size === 0) {
      return [];
    }
    this.assertAvailable(events);
    const woken = new Set<string>();
    for (const raw of events) {
      const cloned = structuredClone(raw);
      const matched = this.#matchEventReceivers(
        byReceiver,
        unique,
        source,
        cloned.type
      );
      if (matched.size === 0) {
        continue;
      }
      this.#storeRecordedEvent(
        source,
        cloned,
        unique,
        matched,
        recordedAt,
        woken
      );
    }
    return [...woken];
  }

  events(scope?: string): readonly EventRecord[] {
    const matched: StoredEvent[] = [];
    for (const stored of this.#events.values()) {
      if (
        scope === undefined ||
        this.#receivers.has(receiverKey(stored.scope, stored.id, scope))
      ) {
        matched.push(stored);
      }
    }
    matched.sort(
      (a, b) => a.recordedAt - b.recordedAt || a.sequence - b.sequence
    );
    return matched.map(toEvent);
  }

  forScope(
    scope: string,
    options?: ((receiver: string) => void) | MemoryScopeOptions
  ): DeliveryStore {
    const onWake = typeof options === "function" ? options : options?.onWake;
    const ownerId =
      (typeof options === "object" ? options.ownerId : undefined) ??
      crypto.randomUUID();
    let leaseId: string | undefined;

    const hasLease = (now: number): boolean => {
      const current = this.#leases.get(scope);
      if (
        leaseId !== undefined &&
        current !== undefined &&
        current.ownerId === ownerId &&
        current.leaseId === leaseId &&
        current.expiresAt > now
      ) {
        return true;
      }
      leaseId = undefined;
      return false;
    };

    return {
      addReceiver: async (target, receiver, now) => {
        if (!hasLease(now)) {
          return false;
        }
        const wake = this.#addReceiver(target, receiver, now);
        if (wake) {
          onWake?.(receiver);
        }
        return true;
      },
      claimLease: async (now, ttlMs) => {
        assertLeaseTtl(ttlMs);
        const current = this.#leases.get(scope);
        if (
          current !== undefined &&
          current.ownerId !== ownerId &&
          current.expiresAt > now
        ) {
          leaseId = undefined;
          return {
            expiresAt: current.expiresAt,
            holder: current.ownerId,
            kind: "held",
          };
        }
        const nextLeaseId = crypto.randomUUID();
        const lease: Lease = {
          claimedAt: now,
          expiresAt: now + ttlMs,
          leaseId: nextLeaseId,
          ownerId,
        };
        this.#leases.set(scope, lease);
        leaseId = nextLeaseId;
        return { kind: "claimed", lease };
      },
      claimNext: async (key, now) => {
        if (!hasLease(now)) {
          return { kind: "unclaimed" };
        }
        return this.#claimNext(scope, key, now);
      },
      failed: async () => this.#status(scope).failedDeliveries,
      observers: async () => this.#listObservers(scope),
      pruneFailed: async (before, now) => this.#pruneFailed(scope, before, now),
      record: async (source, events, receivers, recordedAt) => {
        const woken = this.record(source, events, receivers, recordedAt);
        for (const receiver of woken) {
          onWake?.(receiver);
        }
        return woken;
      },
      recordOutcome: async (key, target, outcome, now) => {
        if (!hasLease(now)) {
          return false;
        }
        this.#recordOutcome(scope, key, target, outcome, now);
        return true;
      },
      releaseClaim: async (key, target, attempts, now) => {
        if (!hasLease(now)) {
          return false;
        }
        this.#releaseClaim(scope, key, target, attempts, now);
        return true;
      },
      releaseLease: async () => {
        if (leaseId === undefined) {
          return;
        }
        const current = this.#leases.get(scope);
        if (
          current !== undefined &&
          current.ownerId === ownerId &&
          current.leaseId === leaseId
        ) {
          this.#leases.delete(scope);
        }
        leaseId = undefined;
      },
      renewLease: async (now, ttlMs) => {
        assertLeaseTtl(ttlMs);
        if (!hasLease(now)) {
          return null;
        }
        const current = this.#leases.get(scope);
        if (current === undefined) {
          leaseId = undefined;
          return null;
        }
        const renewed: Lease = {
          ...current,
          expiresAt: now + ttlMs,
        };
        this.#leases.set(scope, renewed);
        return renewed;
      },
      status: async () => this.#status(scope),
      syncObservers: async (declared, now, recover, incremental = false) => {
        if (!hasLease(now)) {
          return false;
        }
        const owner = this.#syncedScopes.get(scope);
        if (owner !== undefined && owner !== incremental) {
          throw new Error("This scope belongs to a different observer catalog");
        }
        this.#syncedScopes.set(scope, incremental);
        this.#syncObservers(scope, declared, now, recover);
        return true;
      },
    };
  }

  #listObservers(scope: string): PersistedObserver[] {
    const result: PersistedObserver[] = [];
    for (const observer of this.#observers.values()) {
      if (observer.scope === scope) {
        result.push({
          name: observer.name,
          scope: observer.scope,
          source: observer.source,
          types: observer.types === null ? null : [...observer.types],
        });
      }
    }
    return result.sort(byObserverKey);
  }

  #status(scope: string): ObserverStatus {
    const counts = new Map<string, { failed: number; pending: number }>();
    const failedDeliveries: FailedDelivery[] = [];
    for (const delivery of this.#deliveries.values()) {
      if (delivery.scope !== scope) {
        continue;
      }
      const key = JSON.stringify([delivery.source, delivery.observer]);
      const tally = counts.get(key) ?? { failed: 0, pending: 0 };
      counts.set(key, tally);
      if (delivery.status === "failed") {
        tally.failed += 1;
        const stored = this.#events.get(
          eventKey(delivery.eventScope, delivery.eventId)
        );
        failedDeliveries.push({
          attempts: delivery.attempts,
          eventId: delivery.eventId,
          eventType: stored?.type ?? "",
          failedAt:
            delivery.failedAt ?? stored?.failedAt ?? stored?.recordedAt ?? 0,
          lastError: delivery.lastError ?? "failed",
          observer: delivery.observer,
          scope,
          source: delivery.source,
        });
      } else if (delivery.status !== "succeeded") {
        tally.pending += 1;
      }
    }
    failedDeliveries.sort(byFailedDelivery);
    const observers = this.#listObservers(scope).map((observer) => ({
      ...(counts.get(JSON.stringify([observer.source, observer.name])) ?? {
        failed: 0,
        pending: 0,
      }),
      name: observer.name,
      source: observer.source,
      types: observer.types,
    }));
    return { failedDeliveries, observers };
  }

  #addReceiver(target: DeliveryTarget, receiver: string, now: number): boolean {
    const stored = this.#events.get(eventKey(target.scope, target.id));
    if (stored === undefined || stored.failedAt !== null) {
      return false;
    }
    const rKey = receiverKey(target.scope, target.id, receiver);
    if (this.#receivers.has(rKey)) {
      return false;
    }
    const persisted = this.#listObservers(receiver);
    const synced = persisted.length > 0 || this.#syncedScopes.has(receiver);
    if (!synced) {
      this.#receivers.set(rKey, {
        eventId: target.id,
        eventScope: target.scope,
        receivedAt: now,
        scope: receiver,
        state: "unassigned",
      });
      return false;
    }
    const matching = persisted.filter((observer) =>
      matchesObserver(observer, stored.source, stored.type)
    );
    if (matching.length > 0) {
      this.#receivers.set(rKey, {
        eventId: target.id,
        eventScope: target.scope,
        receivedAt: now,
        scope: receiver,
        state: "assigned",
      });
      for (const observer of matching) {
        this.#deliveries.set(
          deliveryKey(target.scope, target.id, receiver, observer.name),
          {
            attempts: 0,
            eventId: target.id,
            eventScope: target.scope,
            failedAt: null,
            lastError: null,
            observer: observer.name,
            retryAt: null,
            scope: receiver,
            source: stored.source,
            status: "pending",
          }
        );
      }
      return true;
    }
    this.#receivers.set(rKey, {
      eventId: target.id,
      eventScope: target.scope,
      receivedAt: now,
      scope: receiver,
      state: "accepted",
    });
    this.#settleEvent(target.scope, target.id, now);
    return false;
  }

  #claimNext(scope: string, key: ObserverKey, now: number): ClaimResult {
    const candidates: {
      readonly delivery: StoredDelivery;
      readonly event: StoredEvent;
    }[] = [];
    for (const delivery of this.#deliveries.values()) {
      if (
        delivery.scope !== scope ||
        delivery.source !== key.source ||
        delivery.observer !== key.name
      ) {
        continue;
      }
      const event = this.#events.get(
        eventKey(delivery.eventScope, delivery.eventId)
      );
      if (event === undefined || event.failedAt !== null) {
        continue;
      }
      candidates.push({ delivery, event });
    }
    candidates.sort(
      (a, b) =>
        a.event.recordedAt - b.event.recordedAt ||
        a.event.sequence - b.event.sequence
    );
    let nextRetryAt: number | null = null;
    for (const { delivery, event } of candidates) {
      if (isDue(delivery, now)) {
        delivery.attempts += 1;
        delivery.status = "running";
        delivery.retryAt = null;
        return {
          attempts: delivery.attempts,
          event: toEvent(event),
          id: event.id,
          kind: "claimed",
          scope: event.scope,
        };
      }
      if (delivery.status === "retry" && delivery.retryAt !== null) {
        nextRetryAt =
          nextRetryAt === null
            ? delivery.retryAt
            : Math.min(nextRetryAt, delivery.retryAt);
      }
    }
    return { kind: "idle", nextRetryAt };
  }

  #releaseClaim(
    scope: string,
    key: ObserverKey,
    target: DeliveryTarget,
    attempts: number,
    now: number
  ): void {
    const delivery = this.#deliveries.get(
      deliveryKey(target.scope, target.id, scope, key.name)
    );
    if (
      delivery === undefined ||
      delivery.source !== key.source ||
      delivery.status !== "running" ||
      delivery.attempts !== attempts
    ) {
      return;
    }
    const restored = Math.max(0, delivery.attempts - 1);
    delivery.attempts = restored;
    if (restored === 0) {
      delivery.status = "pending";
      delivery.retryAt = null;
    } else {
      delivery.status = "retry";
      delivery.retryAt = now;
    }
  }

  #recordOutcome(
    scope: string,
    key: ObserverKey,
    target: DeliveryTarget,
    outcome: OutcomeInput,
    now: number
  ): void {
    const delivery = this.#deliveries.get(
      deliveryKey(target.scope, target.id, scope, key.name)
    );
    if (
      delivery === undefined ||
      delivery.source !== key.source ||
      delivery.status !== "running"
    ) {
      return;
    }
    if (outcome.kind === "succeeded") {
      delivery.status = "succeeded";
      delivery.retryAt = null;
    } else if (outcome.kind === "retry") {
      delivery.status = "retry";
      delivery.retryAt = outcome.retryAt;
      delivery.lastError = outcome.error;
    } else {
      delivery.status = "failed";
      delivery.failedAt = outcome.failedAt;
      delivery.lastError = outcome.error;
      delivery.retryAt = null;
    }
    if (outcome.kind !== "retry") {
      this.#acceptReceiverIfDone(target.scope, target.id, scope);
      this.#settleEvent(target.scope, target.id, now);
    }
  }

  #replaceObservers(
    scope: string,
    declared: readonly ObserverDeclaration[]
  ): Set<string> {
    for (const [key, observer] of this.#observers) {
      if (observer.scope === scope) {
        this.#observers.delete(key);
      }
    }
    const declaredKeys = new Set<string>();
    for (const observer of declared) {
      const key = observerKey(scope, observer.source, observer.name);
      declaredKeys.add(key);
      this.#observers.set(key, {
        name: observer.name,
        scope,
        source: observer.source,
        types: observer.types === null ? null : [...observer.types],
      });
    }
    return declaredKeys;
  }

  #reconcileAssignedDeliveries(
    scope: string,
    declaredKeys: ReadonlySet<string>,
    now: number,
    touchedEvents: Map<string, DeliveryTarget>,
    recover: boolean
  ): void {
    for (const [dKey, delivery] of this.#deliveries) {
      if (delivery.scope !== scope) {
        continue;
      }
      const event = this.#events.get(
        eventKey(delivery.eventScope, delivery.eventId)
      );
      const receiver = this.#receivers.get(
        receiverKey(delivery.eventScope, delivery.eventId, scope)
      );
      if (
        event === undefined ||
        event.failedAt !== null ||
        receiver?.state !== "assigned"
      ) {
        continue;
      }
      if (recover && delivery.status === "running") {
        delivery.status = "failed";
        delivery.failedAt = now;
        delivery.lastError = ABANDONED_DELIVERY_ERROR;
        delivery.retryAt = null;
        touchedEvents.set(eventKey(event.scope, event.id), {
          id: event.id,
          scope: event.scope,
        });
      } else if (
        delivery.status !== "failed" &&
        !declaredKeys.has(
          observerKey(scope, delivery.source, delivery.observer)
        )
      ) {
        this.#deliveries.delete(dKey);
        touchedEvents.set(eventKey(event.scope, event.id), {
          id: event.id,
          scope: event.scope,
        });
      }
    }
  }

  #assignPendingReceivers(
    scope: string,
    declared: readonly ObserverDeclaration[],
    touchedEvents: Map<string, DeliveryTarget>
  ): void {
    for (const receiver of this.#receivers.values()) {
      if (receiver.scope !== scope || receiver.state !== "unassigned") {
        continue;
      }
      const event = this.#events.get(
        eventKey(receiver.eventScope, receiver.eventId)
      );
      if (event === undefined || event.failedAt !== null) {
        continue;
      }
      const matching = declared.filter((observer) =>
        matchesObserver(observer, event.source, event.type)
      );
      if (matching.length === 0) {
        receiver.state = "accepted";
        touchedEvents.set(eventKey(event.scope, event.id), {
          id: event.id,
          scope: event.scope,
        });
        continue;
      }
      receiver.state = "assigned";
      for (const observer of matching) {
        this.#deliveries.set(
          deliveryKey(event.scope, event.id, scope, observer.name),
          {
            attempts: 0,
            eventId: event.id,
            eventScope: event.scope,
            failedAt: null,
            lastError: null,
            observer: observer.name,
            retryAt: null,
            scope,
            source: event.source,
            status: "pending",
          }
        );
      }
    }
  }

  #syncObservers(
    scope: string,
    declared: readonly ObserverDeclaration[],
    now: number,
    recover = true
  ): void {
    const declaredKeys = this.#replaceObservers(scope, declared);
    const touchedEvents = new Map<string, DeliveryTarget>();
    this.#reconcileAssignedDeliveries(
      scope,
      declaredKeys,
      now,
      touchedEvents,
      recover
    );
    this.#assignPendingReceivers(scope, declared, touchedEvents);
    for (const target of touchedEvents.values()) {
      this.#acceptReceiverIfDone(target.scope, target.id, scope);
      this.#settleEvent(target.scope, target.id, now);
    }
  }

  #collectExpiredReceivers(
    scope: string,
    before: number
  ): Map<string, StoredReceiver[]> {
    const expiredByEvent = new Map<string, StoredReceiver[]>();
    for (const receiver of this.#receivers.values()) {
      if (!this.#isExpiredReceiver(receiver, scope, before)) {
        continue;
      }
      const key = eventKey(receiver.eventScope, receiver.eventId);
      const list = expiredByEvent.get(key) ?? [];
      list.push(receiver);
      expiredByEvent.set(key, list);
    }
    return expiredByEvent;
  }

  #isExpiredReceiver(
    receiver: StoredReceiver,
    scope: string,
    before: number
  ): boolean {
    if (
      receiver.state === "accepted" ||
      receiver.receivedAt === null ||
      receiver.receivedAt > before
    ) {
      return false;
    }
    if (receiver.eventScope !== scope && receiver.scope !== scope) {
      return false;
    }
    const event = this.#events.get(
      eventKey(receiver.eventScope, receiver.eventId)
    );
    if (event === undefined || event.failedAt !== null) {
      return false;
    }
    return !this.#hasStartedDelivery(
      receiver.eventScope,
      receiver.eventId,
      receiver.scope
    );
  }

  #dropReceiver(receiver: StoredReceiver): void {
    this.#receivers.delete(
      receiverKey(receiver.eventScope, receiver.eventId, receiver.scope)
    );
    for (const [dKey, delivery] of this.#deliveries) {
      if (
        delivery.eventScope === receiver.eventScope &&
        delivery.eventId === receiver.eventId &&
        delivery.scope === receiver.scope
      ) {
        this.#deliveries.delete(dKey);
      }
    }
  }

  #settleAfterPrune(
    event: StoredEvent,
    before: number,
    fallbackNow: number
  ): void {
    if (!this.#allReceiversAccepted(event.scope, event.id)) {
      return;
    }
    const failure = this.#latestFailureTime(event.scope, event.id);
    if (!failure.hasFailed) {
      this.#deleteEvent(event.scope, event.id);
      return;
    }
    const settledAt = failure.latest ?? fallbackNow;
    if (settledAt <= before) {
      this.#deleteEvent(event.scope, event.id);
    } else {
      event.failedAt = settledAt;
    }
  }

  #pruneFailed(scope: string, before: number, now?: number): number {
    let removed = 0;
    const fallbackNow = now ?? Date.now();
    for (const event of [...this.#events.values()]) {
      if (
        event.scope === scope &&
        event.failedAt !== null &&
        event.failedAt <= before
      ) {
        this.#deleteEvent(event.scope, event.id);
        removed += 1;
      }
    }
    const expiredByEvent = this.#collectExpiredReceivers(scope, before);
    for (const [key, receivers] of expiredByEvent) {
      const event = this.#events.get(key);
      if (event === undefined) {
        continue;
      }
      for (const receiver of receivers) {
        this.#dropReceiver(receiver);
      }
      removed += 1;
      this.#settleAfterPrune(event, before, fallbackNow);
    }
    return removed;
  }

  #hasStartedDelivery(
    eventScope: string,
    eventId: string,
    scope: string
  ): boolean {
    for (const delivery of this.#deliveries.values()) {
      if (
        delivery.eventScope === eventScope &&
        delivery.eventId === eventId &&
        delivery.scope === scope &&
        (delivery.status !== "pending" || delivery.attempts > 0)
      ) {
        return true;
      }
    }
    return false;
  }

  #acceptReceiverIfDone(
    eventScope: string,
    eventId: string,
    scope: string
  ): void {
    const receiver = this.#receivers.get(
      receiverKey(eventScope, eventId, scope)
    );
    if (receiver === undefined || receiver.state !== "assigned") {
      return;
    }
    for (const delivery of this.#deliveries.values()) {
      if (
        delivery.eventScope === eventScope &&
        delivery.eventId === eventId &&
        delivery.scope === scope &&
        !isTerminal(delivery.status)
      ) {
        return;
      }
    }
    receiver.state = "accepted";
  }

  #allReceiversAccepted(eventScope: string, eventId: string): boolean {
    for (const receiver of this.#receivers.values()) {
      if (
        receiver.eventScope === eventScope &&
        receiver.eventId === eventId &&
        receiver.state !== "accepted"
      ) {
        return false;
      }
    }
    return true;
  }

  #latestFailureTime(
    eventScope: string,
    eventId: string
  ): { readonly hasFailed: boolean; readonly latest: number | undefined } {
    let hasFailed = false;
    let latest: number | undefined;
    for (const delivery of this.#deliveries.values()) {
      if (
        delivery.eventScope === eventScope &&
        delivery.eventId === eventId &&
        delivery.status === "failed"
      ) {
        hasFailed = true;
        if (delivery.failedAt !== null) {
          latest =
            latest === undefined
              ? delivery.failedAt
              : Math.max(latest, delivery.failedAt);
        }
      }
    }
    return { hasFailed, latest };
  }

  #settleEvent(eventScope: string, eventId: string, now: number): void {
    const event = this.#events.get(eventKey(eventScope, eventId));
    if (
      event === undefined ||
      !this.#allReceiversAccepted(eventScope, eventId)
    ) {
      return;
    }
    const { hasFailed } = this.#latestFailureTime(eventScope, eventId);
    if (hasFailed) {
      event.failedAt = event.failedAt ?? now;
    } else {
      this.#deleteEvent(eventScope, eventId);
    }
  }

  #deleteEvent(eventScope: string, eventId: string): void {
    this.#events.delete(eventKey(eventScope, eventId));
    for (const [rKey, receiver] of this.#receivers) {
      if (receiver.eventScope === eventScope && receiver.eventId === eventId) {
        this.#receivers.delete(rKey);
      }
    }
    for (const [dKey, delivery] of this.#deliveries) {
      if (delivery.eventScope === eventScope && delivery.eventId === eventId) {
        this.#deliveries.delete(dKey);
      }
    }
  }
}
