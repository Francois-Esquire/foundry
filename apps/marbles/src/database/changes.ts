import type { SqliteDatabase } from "@foundry/lib/sqlite";
import { and, asc, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { batches, inList } from "~/database/lists";
import {
  marblesDeliveries,
  marblesDeliveryClaims,
  marblesObserverScopes,
  marblesObservers,
} from "~/database/tables";
import type { StoreDatabase } from "~/database/types";
import { EmitListeners } from "~/lib/events/records-gate";
import type { RawEvent } from "~/lib/events/source";
import { assertEventScope, toMarblesEvent } from "~/lib/events/source";
import type {
  ClaimResult,
  DeliveryRecord,
  DeliveryStore,
  DeliveryTarget,
  FailedDelivery,
  ObserverDeclaration,
  ObserverKey,
  ObserverSummary,
  OutcomeInput,
  PersistedObserver,
} from "~/lib/events/store";
import {
  applyAddReceiver,
  applyClaim,
  applyOutcome,
  applyReleaseClaim,
  buildDeliveryRecord,
  pruneExpiredReceivers,
  reconcileDelivery,
  removedObservers,
  summarizeDeliveryStatus,
} from "~/lib/events/store";

type CommitTransaction = Pick<SqliteDatabase, "insert" | "select">;
type Tx = Parameters<Parameters<StoreDatabase["transaction"]>[0]>[0];

const receiverIs = (scope: string) =>
  sql`exists (select 1 from json_each(${marblesDeliveries.record}, '$.receivers') where value = ${scope})`;
const notAcceptedBy = (scope: string) =>
  sql`not exists (select 1 from json_each(${marblesDeliveries.record}, '$.accepted') where value = ${scope})`;
const entryFrom = (scope: string, name: string) =>
  sql`from json_each(${marblesDeliveries.record}, '$.deliveries') as s, json_each(s.value) as o where s.key = ${scope} and o.key = ${name}`;
const deliveryWhere = (t: DeliveryTarget) =>
  and(eq(marblesDeliveries.scope, t.scope), eq(marblesDeliveries.id, t.id));

const databaseKeys = new WeakMap<StoreDatabase, string>();
const keyedScopeListeners = new Map<string, Map<string, EmitListeners>>();
const instanceScopeListeners = new WeakMap<
  StoreDatabase,
  Map<string, EmitListeners>
>();

export function registerDatabaseWakeKey(db: StoreDatabase, key: string): void {
  databaseKeys.set(db, key);
}

export function watchScope(
  db: StoreDatabase,
  scope: string,
  listener: () => void
): () => void {
  const key = databaseKeys.get(db);
  if (key !== undefined) {
    const map =
      keyedScopeListeners.get(key) ?? new Map<string, EmitListeners>();
    keyedScopeListeners.set(key, map);
    const set = map.get(scope) ?? new EmitListeners();
    map.set(scope, set);
    const remove = set.add(listener);
    return () => {
      remove();
      if (set.size === 0) {
        map.delete(scope);
        if (map.size === 0) {
          keyedScopeListeners.delete(key);
        }
      }
    };
  }
  const map =
    instanceScopeListeners.get(db) ?? new Map<string, EmitListeners>();
  instanceScopeListeners.set(db, map);
  const set = map.get(scope) ?? new EmitListeners();
  map.set(scope, set);
  const remove = set.add(listener);
  return () => {
    remove();
    if (set.size === 0) {
      map.delete(scope);
    }
  };
}

function wakeScope(db: StoreDatabase, scope: string): void {
  const key = databaseKeys.get(db);
  if (key !== undefined) {
    keyedScopeListeners.get(key)?.get(scope)?.emit();
    return;
  }
  instanceScopeListeners.get(db)?.get(scope)?.emit();
}

export function scheduleWakeScope(db: StoreDatabase, scope: string): void {
  setTimeout(() => {
    wakeScope(db, scope);
  }, 0);
}

export class ChangeRecorder {
  readonly scope: string;
  readonly #listeners = new EmitListeners();
  #waking = false as boolean;

  constructor(scope: string) {
    assertEventScope(scope);
    this.scope = scope;
  }

  async record(
    tx: CommitTransaction,
    source: string,
    events: readonly RawEvent[] | undefined,
    scope: string = this.scope,
    receivers: readonly string[] = [scope]
  ): Promise<void> {
    if (events === undefined || events.length === 0) {
      return;
    }
    const unique = [...new Set(receivers)];
    const persisted = await tx
      .select()
      .from(marblesObservers)
      .where(
        and(
          eq(marblesObservers.source, source),
          inList(marblesObservers.scope, unique)
        )
      );
    if (persisted.length === 0) {
      return;
    }
    const recordedAt = Date.now();
    const rows: (typeof marblesDeliveries.$inferInsert)[] = [];
    let wakeLocal = false;
    for (const raw of events) {
      const record = buildDeliveryRecord(
        source,
        toMarblesEvent(raw, scope),
        recordedAt,
        unique,
        persisted
      );
      if (record === null) {
        continue;
      }
      rows.push({
        failedAt: null,
        id: record.id,
        record,
        recordedAt,
        scope: record.event.scope,
        source,
      });
      wakeLocal ||= Object.hasOwn(record.deliveries, this.scope);
    }
    for (const batch of batches(rows)) {
      await tx.insert(marblesDeliveries).values(batch);
    }
    if (wakeLocal && !this.#waking) {
      this.#waking = true;
      setTimeout(() => {
        this.#waking = false;
        this.#listeners.emit();
      }, 0);
    }
  }

  watch(listener: () => void): () => void {
    return this.#listeners.add(listener);
  }
}

export class DatabaseDeliveryStore implements DeliveryStore {
  readonly #db: StoreDatabase;
  readonly #scope: string;
  readonly #owner: string;

  constructor(db: StoreDatabase, scope: string, owner: string) {
    this.#db = db;
    this.#scope = scope;
    this.#owner = owner;
  }

  addReceiver(
    target: DeliveryTarget,
    receiver: string,
    now: number
  ): Promise<boolean> {
    let wake = false;
    return this.#asHolder(false, async (tx) => {
      const row = (
        await tx.select().from(marblesDeliveries).where(deliveryWhere(target))
      ).at(0);
      if (row === undefined) {
        return true;
      }
      const [synced] = await tx
        .select({ scope: marblesObserverScopes.scope })
        .from(marblesObserverScopes)
        .where(eq(marblesObserverScopes.scope, receiver));
      const persisted = await readObservers(tx, receiver);
      const observers =
        persisted.length > 0 || synced !== undefined ? persisted : undefined;
      const {
        changed,
        next,
        wake: shouldWake,
      } = applyAddReceiver(
        row.record as DeliveryRecord,
        receiver,
        observers,
        now
      );
      if (changed) {
        await writeRow(tx, row, next);
        wake = shouldWake;
      }
      return true;
    }).then((claimed) => {
      if (claimed && wake) {
        wakeScope(this.#db, receiver);
      }
      return claimed;
    });
  }

  claimNext(key: ObserverKey, now: number): Promise<ClaimResult> {
    return this.#asHolder<ClaimResult>({ kind: "unclaimed" }, async (tx) => {
      const entry = entryFrom(this.#scope, key.name);
      const ready = (
        await tx
          .select()
          .from(marblesDeliveries)
          .where(
            and(
              eq(marblesDeliveries.source, key.source),
              isNull(marblesDeliveries.failedAt),
              sql`exists (select 1 ${entry} and (json_extract(o.value, '$.status') = 'pending' or (json_extract(o.value, '$.status') = 'retry' and json_extract(o.value, '$.retryAt') <= ${now})))`
            )
          )
          .orderBy(asc(marblesDeliveries.recordedAt), asc(sql`rowid`))
          .limit(1)
      ).at(0);
      if (ready !== undefined) {
        const record = ready.record as DeliveryRecord;
        const claimed = applyClaim(record, this.#scope, key.name);
        if (claimed !== undefined) {
          await tx
            .update(marblesDeliveries)
            .set({ record: claimed.next })
            .where(deliveryWhere(ready));
          return {
            attempts: claimed.attempts,
            event: structuredClone(record.event),
            id: record.id,
            kind: "claimed",
            scope: record.event.scope,
          };
        }
      }
      const [retry] = await tx
        .select({
          nextRetryAt: sql<
            number | null
          >`min((select json_extract(o.value, '$.retryAt') ${entry} and json_extract(o.value, '$.status') = 'retry'))`,
        })
        .from(marblesDeliveries)
        .where(
          and(
            eq(marblesDeliveries.source, key.source),
            isNull(marblesDeliveries.failedAt)
          )
        );
      return { kind: "idle", nextRetryAt: retry?.nextRetryAt ?? null };
    });
  }

  async failed(): Promise<readonly FailedDelivery[]> {
    return summarizeDeliveryStatus(
      [],
      await readScopeDeliveries(this.#db, this.#scope),
      this.#scope
    ).failedDeliveries;
  }

  observers(): Promise<readonly PersistedObserver[]> {
    return readObservers(this.#db, this.#scope);
  }

  pruneFailed(before: number, now?: number): Promise<number> {
    return this.#db.transaction(async (tx) => {
      const res = await tx
        .delete(marblesDeliveries)
        .where(
          and(
            eq(marblesDeliveries.scope, this.#scope),
            isNotNull(marblesDeliveries.failedAt),
            lte(marblesDeliveries.failedAt, before)
          )
        );
      let removed = (res as { readonly rowsAffected: number }).rowsAffected;
      const pending = await tx
        .select()
        .from(marblesDeliveries)
        .where(
          and(
            isNull(marblesDeliveries.failedAt),
            or(
              eq(marblesDeliveries.scope, this.#scope),
              receiverIs(this.#scope)
            ),
            sql`exists (select 1 from json_each(${marblesDeliveries.record}, '$.receivedAt') where value <= ${before})`
          )
        );
      for (const row of pending) {
        const pruned = pruneExpiredReceivers(
          row.record as DeliveryRecord,
          before,
          now,
          row.scope === this.#scope ? undefined : this.#scope
        );
        if (pruned.changed) {
          await writeRow(tx, row, pruned.next);
          removed += 1;
        }
      }
      return removed;
    });
  }

  recordOutcome(
    key: ObserverKey,
    target: DeliveryTarget,
    outcome: OutcomeInput,
    now: number
  ): Promise<boolean> {
    return this.#asHolder(false, async (tx) => {
      const row = (
        await tx.select().from(marblesDeliveries).where(deliveryWhere(target))
      ).at(0);
      if (row !== undefined) {
        const res = applyOutcome(
          row.record as DeliveryRecord,
          this.#scope,
          key.name,
          outcome,
          now
        );
        if (res.changed) {
          await writeRow(tx, row, res.next);
        }
      }
      return true;
    });
  }

  releaseClaim(
    key: ObserverKey,
    target: DeliveryTarget,
    attempts: number,
    now: number
  ): Promise<boolean> {
    return this.#asHolder(false, async (tx) => {
      const row = (
        await tx.select().from(marblesDeliveries).where(deliveryWhere(target))
      ).at(0);
      if (row !== undefined) {
        const res = applyReleaseClaim(
          row.record as DeliveryRecord,
          this.#scope,
          key.name,
          attempts,
          now
        );
        if (res.changed) {
          await tx
            .update(marblesDeliveries)
            .set({ record: res.next })
            .where(deliveryWhere(row));
        }
      }
      return true;
    });
  }

  syncObservers(
    declared: readonly ObserverDeclaration[],
    now: number
  ): Promise<boolean> {
    return this.#asHolder(false, async (tx) => {
      const removedBySource = removedObservers(
        await readObservers(tx, this.#scope),
        declared
      );
      await tx
        .delete(marblesObservers)
        .where(eq(marblesObservers.scope, this.#scope));
      const rows = declared.map((o) => ({
        name: o.name,
        scope: this.#scope,
        source: o.source,
        types: o.types === null ? null : [...o.types],
      }));
      for (const batch of batches(rows)) {
        await tx.insert(marblesObservers).values(batch);
      }
      await tx
        .insert(marblesObserverScopes)
        .values({ scope: this.#scope, syncedAt: now })
        .onConflictDoUpdate({
          set: { syncedAt: now },
          target: marblesObserverScopes.scope,
        });
      await this.#reconcileActive(tx, removedBySource, declared, now);
      return true;
    });
  }

  async #reconcileActive(
    tx: Tx,
    removedBySource: ReadonlyMap<string, ReadonlySet<string>>,
    declared: readonly ObserverDeclaration[],
    now: number
  ): Promise<void> {
    const active = await tx
      .select()
      .from(marblesDeliveries)
      .where(
        and(
          isNull(marblesDeliveries.failedAt),
          receiverIs(this.#scope),
          notAcceptedBy(this.#scope)
        )
      );
    for (const row of active) {
      const { changed, next } = reconcileDelivery(
        row.record as DeliveryRecord,
        this.#scope,
        removedBySource.get(row.source),
        now,
        declared
      );
      if (changed) {
        await writeRow(tx, row, next);
      }
    }
  }

  #asHolder<T>(unclaimed: T, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.#db.transaction(async (tx) => {
      const [row] = await tx
        .select({ ownerId: marblesDeliveryClaims.ownerId })
        .from(marblesDeliveryClaims)
        .where(eq(marblesDeliveryClaims.scope, this.#scope));
      return row?.ownerId === this.#owner ? work(tx) : unclaimed;
    });
  }
}

const writeRow = (
  tx: Pick<StoreDatabase, "delete" | "update">,
  target: DeliveryTarget,
  next: DeliveryRecord | null
) =>
  next === null
    ? tx.delete(marblesDeliveries).where(deliveryWhere(target))
    : tx
        .update(marblesDeliveries)
        .set({ failedAt: next.failedAt, record: next })
        .where(deliveryWhere(target));

const readObservers = (
  db: Pick<StoreDatabase, "select">,
  scope: string
): Promise<readonly PersistedObserver[]> =>
  db
    .select()
    .from(marblesObservers)
    .where(eq(marblesObservers.scope, scope))
    .orderBy(asc(marblesObservers.source), asc(marblesObservers.name));

const readScopeDeliveries = async (
  db: Pick<StoreDatabase, "select">,
  scope: string
): Promise<readonly DeliveryRecord[]> =>
  (
    await db
      .select({ record: marblesDeliveries.record })
      .from(marblesDeliveries)
      .where(receiverIs(scope))
  ).map((r) => r.record as DeliveryRecord);

export async function readObserverStatus(
  database: Pick<StoreDatabase, "select">,
  scope: string
): Promise<{
  readonly failedDeliveries: readonly FailedDelivery[];
  readonly observers: readonly ObserverSummary[];
}> {
  const [observers, records] = await Promise.all([
    readObservers(database, scope),
    readScopeDeliveries(database, scope),
  ]);
  return summarizeDeliveryStatus(observers, records, scope);
}
