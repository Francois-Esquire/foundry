import type { MarblesEvent } from "~/lib/events/source";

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
export interface ObserverDelivery {
  readonly attempts: number;
  readonly failedAt?: number;
  readonly lastError?: string;
  readonly retryAt?: number;
  readonly status: ObserverDeliveryStatus;
}
export interface DeliveryRecord {
  readonly accepted: readonly string[];
  readonly deliveries: Readonly<
    Record<string, Readonly<Record<string, ObserverDelivery>>>
  >;
  readonly event: MarblesEvent;
  readonly failedAt: number | null;
  readonly id: string;
  readonly receivedAt?: Readonly<Record<string, number>>;
  readonly receivers: readonly string[];
  readonly recordedAt: number;
  readonly source: string;
}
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
export type ClaimResult =
  | {
      readonly attempts: number;
      readonly event: MarblesEvent;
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
  claimNext(key: ObserverKey, now: number): Promise<ClaimResult>;
  failed(): Promise<readonly FailedDelivery[]>;
  observers(): Promise<readonly PersistedObserver[]>;
  pruneFailed(before: number, now?: number): Promise<number>;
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
  syncObservers(
    declared: readonly ObserverDeclaration[],
    now: number
  ): Promise<boolean>;
}

const ABANDONED_ERROR = "the deliverer stopped while the handler was running";
const isTerminal = (e: ObserverDelivery): boolean =>
  e.status === "succeeded" || e.status === "failed";
const isDue = (e: ObserverDelivery, now: number): boolean =>
  e.status === "pending" || (e.status === "retry" && (e.retryAt ?? 0) <= now);
const byKey = (a: ObserverKey, b: ObserverKey): number =>
  a.source.localeCompare(b.source) || a.name.localeCompare(b.name);
const obsId = (scope: string, k: ObserverKey): string =>
  `${scope}\0${k.source}\0${k.name}`;
const recId = (t: DeliveryTarget): string => `${t.scope}\0${t.id}`;
const isActive = (r: DeliveryRecord, scope: string): boolean =>
  r.failedAt === null &&
  r.receivers.includes(scope) &&
  !r.accepted.includes(scope);

function ownGet<V>(
  record: Readonly<Record<string, V>> | undefined,
  key: string
): V | undefined {
  return record !== undefined && Object.hasOwn(record, key)
    ? record[key]
    : undefined;
}

function setKey<V>(target: Record<string, V>, key: string, value: V): void {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}

function withKey<V>(
  record: Readonly<Record<string, V>>,
  key: string,
  value: V
): Record<string, V> {
  const next: Record<string, V> = {};
  for (const [k, v] of Object.entries(record)) {
    setKey(next, k, v);
  }
  setKey(next, key, value);
  return next;
}

export function buildDeliveryRecord(
  source: string,
  event: MarblesEvent,
  recordedAt: number,
  receivers: readonly string[],
  observers: readonly PersistedObserver[]
): DeliveryRecord | null {
  const unique = [...new Set(receivers)];
  const accepted: string[] = [];
  const deliveries: Record<string, Record<string, ObserverDelivery>> = {};
  for (const receiver of unique) {
    const matching = observers.filter(
      (o) =>
        o.scope === receiver &&
        o.source === source &&
        (o.types === null || o.types.includes(event.type))
    );
    if (matching.length === 0) {
      accepted.push(receiver);
    } else {
      setKey(
        deliveries,
        receiver,
        Object.fromEntries(
          matching.map((o) => [o.name, { attempts: 0, status: "pending" }])
        )
      );
    }
  }
  if (accepted.length === unique.length) {
    return null;
  }
  return {
    accepted,
    deliveries,
    event,
    failedAt: null,
    id: event.id,
    receivers: unique,
    recordedAt,
    source,
  };
}

const settleRecord = (
  record: DeliveryRecord,
  accepted: readonly string[],
  deliveries: DeliveryRecord["deliveries"],
  now: number
): DeliveryRecord | null => {
  if (!record.receivers.every((r) => accepted.includes(r))) {
    return { ...record, accepted, deliveries };
  }
  const failed = Object.values(deliveries).some((s) =>
    Object.values(s).some((e) => e.status === "failed")
  );
  return failed
    ? { ...record, accepted, deliveries, failedAt: record.failedAt ?? now }
    : null;
};

function latestFailureTime(
  deliveries: DeliveryRecord["deliveries"]
): number | undefined {
  let latest: number | undefined;
  for (const scoped of Object.values(deliveries)) {
    for (const entry of Object.values(scoped)) {
      if (entry.status === "failed" && entry.failedAt !== undefined) {
        latest =
          latest === undefined
            ? entry.failedAt
            : Math.max(latest, entry.failedAt);
      }
    }
  }
  return latest;
}

function assignReceiver(
  record: DeliveryRecord,
  scope: string,
  observers: readonly ObserverDeclaration[],
  now: number
): DeliveryRecord | null {
  const matching = observers.filter(
    (o) =>
      o.source === record.source &&
      (o.types === null || o.types.includes(record.event.type))
  );
  if (matching.length > 0) {
    return {
      ...record,
      deliveries: withKey(
        record.deliveries,
        scope,
        Object.fromEntries(
          matching.map((o) => [o.name, { attempts: 0, status: "pending" }])
        )
      ),
    };
  }
  const accepted = record.accepted.includes(scope)
    ? record.accepted
    : [...record.accepted, scope];
  return settleRecord(record, accepted, record.deliveries, now);
}

export function applyAddReceiver(
  record: DeliveryRecord,
  receiver: string,
  observers: readonly ObserverDeclaration[] | undefined,
  now: number
) {
  if (record.failedAt !== null || record.receivers.includes(receiver)) {
    return { changed: false, next: record, wake: false };
  }
  const added: DeliveryRecord = {
    ...record,
    receivedAt: withKey(record.receivedAt ?? {}, receiver, now),
    receivers: [...record.receivers, receiver],
  };
  if (observers === undefined) {
    return { changed: true, next: added, wake: false };
  }
  const next = assignReceiver(added, receiver, observers, now);
  return {
    changed: true,
    next,
    wake: ownGet(next?.deliveries, receiver) !== undefined,
  };
}

export function pruneExpiredReceivers(
  record: DeliveryRecord,
  before: number,
  now?: number,
  onlyReceiver?: string
): { readonly changed: boolean; readonly next: DeliveryRecord | null } {
  const { receivedAt, ...rest } = record;
  if (record.failedAt !== null || receivedAt === undefined) {
    return { changed: false, next: record };
  }
  const expired = new Set(
    record.receivers.filter((r) => {
      if (onlyReceiver !== undefined && r !== onlyReceiver) {
        return false;
      }
      if (record.accepted.includes(r)) {
        return false;
      }
      if ((ownGet(receivedAt, r) ?? Number.POSITIVE_INFINITY) > before) {
        return false;
      }
      const entries = ownGet(record.deliveries, r);
      if (
        entries !== undefined &&
        Object.values(entries).some(
          (e) => e.status !== "pending" || e.attempts > 0
        )
      ) {
        return false;
      }
      return true;
    })
  );
  if (expired.size === 0) {
    return { changed: false, next: record };
  }
  const omit = <T>(m: Readonly<Record<string, T>>) =>
    Object.fromEntries(Object.entries(m).filter(([k]) => !expired.has(k)));
  const deliveries = omit(record.deliveries);
  const kept = omit(receivedAt);
  const settledAt = latestFailureTime(deliveries) ?? now ?? Date.now();
  const next = settleRecord(
    {
      ...rest,
      deliveries,
      ...(Object.keys(kept).length === 0 ? {} : { receivedAt: kept }),
      receivers: record.receivers.filter((r) => !expired.has(r)),
    },
    record.accepted,
    deliveries,
    settledAt
  );
  return {
    changed: true,
    next:
      next !== null && next.failedAt !== null && next.failedAt <= before
        ? null
        : next,
  };
}

export function applyClaim(
  record: DeliveryRecord,
  scope: string,
  name: string
): { readonly attempts: number; readonly next: DeliveryRecord } | undefined {
  const scoped = ownGet(record.deliveries, scope);
  const entry = ownGet(scoped, name);
  if (scoped === undefined || entry === undefined) {
    return undefined;
  }
  const attempts = entry.attempts + 1;
  return {
    attempts,
    next: {
      ...record,
      deliveries: withKey(
        record.deliveries,
        scope,
        withKey(scoped, name, { attempts, status: "running" })
      ),
    },
  };
}

function updateScope(
  record: DeliveryRecord,
  scope: string,
  now: number,
  mapEntry: (
    name: string,
    entry: ObserverDelivery
  ) => ObserverDelivery | undefined
): { readonly changed: boolean; readonly next: DeliveryRecord | null } {
  const scoped = ownGet(record.deliveries, scope);
  if (scoped === undefined) {
    return { changed: false, next: record };
  }
  let changed = false;
  const updated: Record<string, ObserverDelivery> = {};
  for (const [name, entry] of Object.entries(scoped)) {
    const mapped = mapEntry(name, entry);
    changed ||= mapped !== entry;
    if (mapped !== undefined) {
      setKey(updated, name, mapped);
    }
  }
  if (!changed) {
    return { changed: false, next: record };
  }
  const deliveries = withKey(record.deliveries, scope, updated);
  const accepted =
    Object.values(updated).every(isTerminal) && !record.accepted.includes(scope)
      ? [...record.accepted, scope]
      : record.accepted;
  return {
    changed: true,
    next: settleRecord(record, accepted, deliveries, now),
  };
}

export function applyReleaseClaim(
  record: DeliveryRecord,
  scope: string,
  name: string,
  attempts: number,
  now: number
): { readonly changed: boolean; readonly next: DeliveryRecord } {
  const scoped = ownGet(record.deliveries, scope);
  const entry = ownGet(scoped, name);
  if (
    scoped === undefined ||
    entry === undefined ||
    entry.status !== "running" ||
    entry.attempts !== attempts
  ) {
    return { changed: false, next: record };
  }
  const restoredAttempts = Math.max(0, entry.attempts - 1);
  const nextEntry: ObserverDelivery =
    restoredAttempts === 0
      ? { attempts: 0, status: "pending" }
      : { attempts: restoredAttempts, retryAt: now, status: "retry" };
  return {
    changed: true,
    next: {
      ...record,
      deliveries: withKey(
        record.deliveries,
        scope,
        withKey(scoped, name, nextEntry)
      ),
    },
  };
}

export function applyOutcome(
  record: DeliveryRecord,
  scope: string,
  name: string,
  outcome: OutcomeInput,
  now: number
): { readonly changed: boolean; readonly next: DeliveryRecord | null } {
  return updateScope(record, scope, now, (key, entry) => {
    if (key !== name || entry.status !== "running") {
      return entry;
    }
    const { attempts } = entry;
    if (outcome.kind === "succeeded") {
      return { attempts, status: "succeeded" };
    }
    return outcome.kind === "retry"
      ? {
          attempts,
          lastError: outcome.error,
          retryAt: outcome.retryAt,
          status: "retry",
        }
      : {
          attempts,
          failedAt: outcome.failedAt,
          lastError: outcome.error,
          status: "failed",
        };
  });
}

export function removedObservers(
  existing: readonly ObserverKey[],
  declared: readonly ObserverKey[]
): Map<string, Set<string>> {
  const keep = new Set(declared.map((o) => `${o.source}\0${o.name}`));
  const removed = new Map<string, Set<string>>();
  for (const o of existing) {
    if (!keep.has(`${o.source}\0${o.name}`)) {
      const names = removed.get(o.source) ?? new Set();
      names.add(o.name);
      removed.set(o.source, names);
    }
  }
  return removed;
}

export function reconcileDelivery(
  record: DeliveryRecord,
  scope: string,
  removed: ReadonlySet<string> | undefined,
  now: number,
  declared?: readonly ObserverDeclaration[]
): { readonly changed: boolean; readonly next: DeliveryRecord | null } {
  if (
    ownGet(record.deliveries, scope) === undefined &&
    declared !== undefined
  ) {
    return {
      changed: true,
      next: assignReceiver(record, scope, declared, now),
    };
  }
  return updateScope(record, scope, now, (name, entry) => {
    if (entry.status === "running") {
      return {
        attempts: entry.attempts,
        failedAt: now,
        lastError: ABANDONED_ERROR,
        status: "failed",
      };
    }
    return removed?.has(name) && entry.status !== "failed" ? undefined : entry;
  });
}

export function summarizeDeliveryStatus(
  observers: readonly PersistedObserver[],
  records: readonly DeliveryRecord[],
  scope: string
): {
  readonly failedDeliveries: readonly FailedDelivery[];
  readonly observers: readonly ObserverSummary[];
} {
  const counts = new Map<string, { failed: number; pending: number }>();
  const failedDeliveries: FailedDelivery[] = [];
  for (const r of records) {
    for (const [observer, entry] of Object.entries(
      ownGet(r.deliveries, scope) ?? {}
    )) {
      const key = `${r.source}\0${observer}`;
      const tally = counts.get(key) ?? { failed: 0, pending: 0 };
      counts.set(key, tally);
      if (entry.status === "failed") {
        tally.failed += 1;
        failedDeliveries.push({
          attempts: entry.attempts,
          eventId: r.event.id,
          eventType: r.event.type,
          failedAt: entry.failedAt ?? r.failedAt ?? r.recordedAt,
          lastError: entry.lastError ?? "failed",
          observer,
          scope,
          source: r.source,
        });
      } else if (entry.status !== "succeeded") {
        tally.pending += 1;
      }
    }
  }
  failedDeliveries.sort(
    (a, b) =>
      b.failedAt - a.failedAt ||
      a.source.localeCompare(b.source) ||
      a.observer.localeCompare(b.observer) ||
      a.eventId.localeCompare(b.eventId)
  );
  return {
    failedDeliveries,
    observers: [...observers].sort(byKey).map((o) => ({
      ...(counts.get(`${o.source}\0${o.name}`) ?? { failed: 0, pending: 0 }),
      name: o.name,
      source: o.source,
      types: o.types,
    })),
  };
}

export class MemoryDeliveryStore {
  readonly #observers = new Map<string, PersistedObserver>();
  readonly #records = new Map<string, DeliveryRecord>();
  readonly #syncedScopes = new Set<string>();

  record(
    source: string,
    events: readonly MarblesEvent[],
    receivers: readonly string[],
    recordedAt: number
  ): readonly string[] {
    const woken = new Set<string>();
    const persisted = [...this.#observers.values()];
    for (const event of events) {
      const built = buildDeliveryRecord(
        source,
        structuredClone(event),
        recordedAt,
        receivers,
        persisted
      );
      if (built === null) {
        continue;
      }
      this.#records.set(
        recId({ id: built.id, scope: built.event.scope }),
        built
      );
      for (const r of Object.keys(built.deliveries)) {
        woken.add(r);
      }
    }
    return [...woken];
  }

  records(): readonly DeliveryRecord[] {
    return [...this.#records.values()].map((r) => structuredClone(r));
  }

  forScope(scope: string, onWake?: (receiver: string) => void): DeliveryStore {
    const write = (id: string, next: DeliveryRecord | null) =>
      next === null ? this.#records.delete(id) : this.#records.set(id, next);
    return {
      addReceiver: async (target, receiver, now) => {
        const id = recId(target);
        const r = this.#records.get(id);
        if (r !== undefined) {
          const persisted = [...this.#observers.values()].filter(
            (o) => o.scope === receiver
          );
          const observers =
            persisted.length > 0 || this.#syncedScopes.has(receiver)
              ? persisted
              : undefined;
          const applied = applyAddReceiver(r, receiver, observers, now);
          if (applied.changed) {
            write(id, applied.next);
            if (applied.wake) {
              onWake?.(receiver);
            }
          }
        }
        return true;
      },
      claimNext: async (key, now) => this.#claimNext(scope, key, now),
      failed: async () =>
        summarizeDeliveryStatus([], [...this.#records.values()], scope)
          .failedDeliveries,
      observers: async () =>
        [...this.#observers.values()]
          .filter((o) => o.scope === scope)
          .sort(byKey)
          .map((o) => ({
            ...o,
            types: o.types === null ? null : [...o.types],
          })),
      pruneFailed: async (before, now) => {
        let removed = 0;
        for (const [id, r] of this.#records) {
          if (
            r.event.scope === scope &&
            r.failedAt !== null &&
            r.failedAt <= before
          ) {
            this.#records.delete(id);
            removed += 1;
            continue;
          }
          if (r.event.scope !== scope && !r.receivers.includes(scope)) {
            continue;
          }
          const pruned = pruneExpiredReceivers(
            r,
            before,
            now,
            r.event.scope === scope ? undefined : scope
          );
          if (pruned.changed) {
            write(id, pruned.next);
            removed += 1;
          }
        }
        return removed;
      },
      recordOutcome: async (key, target, outcome, now) => {
        const id = recId(target);
        const r = this.#records.get(id);
        if (r !== undefined) {
          const res = applyOutcome(r, scope, key.name, outcome, now);
          if (res.changed) {
            write(id, res.next);
          }
        }
        return true;
      },
      releaseClaim: async (key, target, attempts, now) => {
        const id = recId(target);
        const r = this.#records.get(id);
        if (r !== undefined) {
          const res = applyReleaseClaim(r, scope, key.name, attempts, now);
          if (res.changed) {
            this.#records.set(id, res.next);
          }
        }
        return true;
      },
      syncObservers: async (declared, now) => {
        this.#syncObservers(scope, declared, now, write);
        return true;
      },
    };
  }

  #claimNext(scope: string, key: ObserverKey, now: number): ClaimResult {
    let nextRetryAt: number | null = null;
    for (const [id, r] of this.#records) {
      if (r.source !== key.source || !isActive(r, scope)) {
        continue;
      }
      const entry = ownGet(ownGet(r.deliveries, scope), key.name);
      if (entry === undefined) {
        continue;
      }
      if (isDue(entry, now)) {
        const claimed = applyClaim(r, scope, key.name);
        if (claimed !== undefined) {
          this.#records.set(id, claimed.next);
          return {
            attempts: claimed.attempts,
            event: structuredClone(r.event),
            id: r.id,
            kind: "claimed",
            scope: r.event.scope,
          };
        }
      } else if (entry.status === "retry" && entry.retryAt !== undefined) {
        nextRetryAt =
          nextRetryAt === null
            ? entry.retryAt
            : Math.min(nextRetryAt, entry.retryAt);
      }
    }
    return { kind: "idle", nextRetryAt };
  }

  #syncObservers(
    scope: string,
    declared: readonly ObserverDeclaration[],
    now: number,
    write: (id: string, next: DeliveryRecord | null) => unknown
  ): void {
    this.#syncedScopes.add(scope);
    const existing: PersistedObserver[] = [];
    for (const [id, o] of this.#observers) {
      if (o.scope === scope) {
        existing.push(o);
        this.#observers.delete(id);
      }
    }
    const removedBySource = removedObservers(existing, declared);
    for (const o of declared) {
      this.#observers.set(obsId(scope, o), {
        name: o.name,
        scope,
        source: o.source,
        types: o.types === null ? null : [...o.types],
      });
    }
    for (const [id, r] of this.#records) {
      if (!isActive(r, scope)) {
        continue;
      }
      const { changed, next } = reconcileDelivery(
        r,
        scope,
        removedBySource.get(r.source),
        now,
        declared
      );
      if (changed) {
        write(id, next);
      }
    }
  }
}
