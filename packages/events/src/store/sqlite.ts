import type { SqliteDatabase } from "@foundry/lib/sqlite";
import {
  commitEffects,
  resolveMaxParameters,
  rowBatches,
  writeTransaction,
} from "@foundry/lib/sqlite";
import { Turns } from "@foundry/lib/turns";
import type { SQL } from "drizzle-orm";
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import type { BatchItem, BatchResponse } from "drizzle-orm/batch";
import { EmitListeners } from "../listeners";
import type { EventRecord, EventRecordData } from "../source";
import { assertEventScope } from "../source";
import type {
  ClaimResult,
  DeliveryStore,
  DeliveryTarget,
  FailedDelivery,
  Lease,
  LeaseResult,
  ObserverDeclaration,
  ObserverKey,
  ObserverStatus,
  ObserverSummary,
  OutcomeInput,
  PersistedObserver,
} from "./delivery";
import { ABANDONED_DELIVERY_ERROR, matchesObserver } from "./delivery";
import {
  type CommitResult,
  type EventBatch,
  type EventWrite,
  ScopedStore,
} from "./index";
import {
  marblesDeliveryLeases,
  marblesEventDeliveries,
  marblesEventReceivers,
  marblesEvents,
  marblesObserverScopes,
  marblesObservers,
} from "./tables";

export type StoreDatabase = SqliteDatabase & {
  batch?: <U extends BatchItem<"sqlite">, T extends readonly [U, ...U[]]>(
    batch: T
  ) => Promise<BatchResponse<T>>;
};

type CommitTransaction = Pick<SqliteDatabase, "insert" | "select">;

const EVENT_INSERT_COLUMNS = 9;
const RECEIVER_INSERT_COLUMNS = 5;
const DELIVERY_INSERT_COLUMNS = 10;
const OBSERVER_INSERT_COLUMNS = 4;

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

export function wakeScope(db: StoreDatabase, scope: string): void {
  const key = databaseKeys.get(db);
  if (key !== undefined) {
    keyedScopeListeners.get(key)?.get(scope)?.emit();
    return;
  }
  instanceScopeListeners.get(db)?.get(scope)?.emit();
}

function assertLeaseTtl(ttlMs: number): void {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError("leaseTtlMs must be a positive finite number");
  }
}

const byFailedDelivery = (a: FailedDelivery, b: FailedDelivery): number =>
  b.failedAt - a.failedAt ||
  a.source.localeCompare(b.source) ||
  a.observer.localeCompare(b.observer) ||
  a.eventId.localeCompare(b.eventId);

const byObserverKey = (a: ObserverKey, b: ObserverKey): number =>
  a.source.localeCompare(b.source) || a.name.localeCompare(b.name);

async function runBatch(
  db: StoreDatabase,
  statements: readonly BatchItem<"sqlite">[]
): Promise<readonly unknown[]> {
  if (statements.length === 0) {
    return [];
  }
  if (typeof db.batch !== "function") {
    throw new Error(
      "DatabaseDeliveryStore requires a SQLite database with batch() support"
    );
  }
  return await db.batch(
    statements as readonly [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]
  );
}

const leaseHeldSql = (
  scope: string,
  ownerId: string,
  leaseId: string,
  now: number
): SQL =>
  sql`exists (select 1 from ${marblesDeliveryLeases} where ${marblesDeliveryLeases.scope} = ${scope} and ${marblesDeliveryLeases.ownerId} = ${ownerId} and ${marblesDeliveryLeases.leaseId} = ${leaseId} and ${marblesDeliveryLeases.expiresAt} > ${now})`;

const selectLeaseHeld = (
  db: StoreDatabase,
  scope: string,
  ownerId: string,
  leaseId: string,
  now: number
) =>
  db
    .select({ leaseId: marblesDeliveryLeases.leaseId })
    .from(marblesDeliveryLeases)
    .where(
      and(
        eq(marblesDeliveryLeases.scope, scope),
        eq(marblesDeliveryLeases.ownerId, ownerId),
        eq(marblesDeliveryLeases.leaseId, leaseId),
        gt(marblesDeliveryLeases.expiresAt, now)
      )
    )
    .limit(1);

async function readObserversForScopes(
  db: Pick<SqliteDatabase, "select">,
  source: string,
  scopes: readonly string[],
  maxParameters: number
): Promise<PersistedObserver[]> {
  const rows: PersistedObserver[] = [];
  for (const chunk of rowBatches(scopes, 1, maxParameters, 1)) {
    const found = await db
      .select({
        name: marblesObservers.name,
        scope: marblesObservers.scope,
        source: marblesObservers.source,
        types: marblesObservers.types,
      })
      .from(marblesObservers)
      .where(
        and(
          eq(marblesObservers.source, source),
          inArray(marblesObservers.scope, chunk)
        )
      );
    rows.push(...found);
  }
  return rows;
}

interface PreparedRecording {
  readonly deliveryRows: (typeof marblesEventDeliveries.$inferInsert)[];
  readonly eventRows: (typeof marblesEvents.$inferInsert)[];
  readonly receiverRows: (typeof marblesEventReceivers.$inferInsert)[];
  readonly woken: readonly string[];
}

function groupObserversByReceiver(
  persisted: readonly PersistedObserver[]
): Map<string, PersistedObserver[]> {
  const byReceiver = new Map<string, PersistedObserver[]>();
  for (const observer of persisted) {
    const list = byReceiver.get(observer.scope) ?? [];
    list.push(observer);
    byReceiver.set(observer.scope, list);
  }
  return byReceiver;
}

function matchEventReceivers(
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

function prepareRecording(
  source: string,
  events: readonly EventRecord[],
  uniqueReceivers: readonly string[],
  persisted: readonly PersistedObserver[],
  recordedAt: number
): PreparedRecording {
  const byReceiver = groupObserversByReceiver(persisted);
  const eventRows: (typeof marblesEvents.$inferInsert)[] = [];
  const receiverRows: (typeof marblesEventReceivers.$inferInsert)[] = [];
  const deliveryRows: (typeof marblesEventDeliveries.$inferInsert)[] = [];
  const woken = new Set<string>();

  for (const event of events) {
    const matched = matchEventReceivers(
      byReceiver,
      uniqueReceivers,
      source,
      event.type
    );
    if (matched.size === 0) {
      continue;
    }
    eventRows.push({
      data: event.data,
      failedAt: null,
      id: event.id,
      payloadVersion: 1,
      recordedAt,
      scope: event.scope,
      source,
      timestamp: event.timestamp,
      type: event.type,
    });
    for (const receiver of uniqueReceivers) {
      const list = matched.get(receiver);
      receiverRows.push({
        eventId: event.id,
        eventScope: event.scope,
        receivedAt: null,
        scope: receiver,
        state: list === undefined ? "accepted" : "assigned",
      });
      if (list === undefined) {
        continue;
      }
      woken.add(receiver);
      for (const observer of list) {
        deliveryRows.push({
          attempts: 0,
          eventId: event.id,
          eventScope: event.scope,
          failedAt: null,
          lastError: null,
          observer: observer.name,
          retryAt: null,
          scope: receiver,
          source,
          status: "pending",
        });
      }
    }
  }
  return {
    deliveryRows,
    eventRows,
    receiverRows,
    woken: [...woken],
  };
}

function targetSettlementStatements(
  db: StoreDatabase,
  target: DeliveryTarget,
  held: SQL,
  now: number
): BatchItem<"sqlite">[] {
  const noOpenReceiver = sql`not exists (select 1 from ${marblesEventReceivers} r where r.event_scope = ${target.scope} and r.event_id = ${target.id} and r.state != 'accepted')`;
  const hasFailedDelivery = sql`exists (select 1 from ${marblesEventDeliveries} d where d.event_scope = ${target.scope} and d.event_id = ${target.id} and d.status = 'failed')`;
  const noFailedDelivery = sql`not exists (select 1 from ${marblesEventDeliveries} d where d.event_scope = ${target.scope} and d.event_id = ${target.id} and d.status = 'failed')`;
  return [
    db
      .update(marblesEvents)
      .set({ failedAt: sql`coalesce(${marblesEvents.failedAt}, ${now})` })
      .where(
        and(
          eq(marblesEvents.scope, target.scope),
          eq(marblesEvents.id, target.id),
          isNull(marblesEvents.failedAt),
          noOpenReceiver,
          hasFailedDelivery,
          held
        )
      ),
    db
      .delete(marblesEventDeliveries)
      .where(
        and(
          eq(marblesEventDeliveries.eventScope, target.scope),
          eq(marblesEventDeliveries.eventId, target.id),
          noOpenReceiver,
          noFailedDelivery,
          held
        )
      ),
    db
      .delete(marblesEventReceivers)
      .where(
        and(
          eq(marblesEventReceivers.eventScope, target.scope),
          eq(marblesEventReceivers.eventId, target.id),
          noOpenReceiver,
          noFailedDelivery,
          held
        )
      ),
    db
      .delete(marblesEvents)
      .where(
        and(
          eq(marblesEvents.scope, target.scope),
          eq(marblesEvents.id, target.id),
          isNull(marblesEvents.failedAt),
          sql`not exists (select 1 from ${marblesEventReceivers} r where r.event_scope = ${target.scope} and r.event_id = ${target.id})`,
          held
        )
      ),
  ];
}

async function recordInTransaction(
  tx: CommitTransaction,
  source: string,
  events: readonly EventRecord[],
  receivers: readonly string[],
  recordedAt: number,
  maxParameters: number
): Promise<readonly string[]> {
  const unique = [...new Set(receivers)];
  const persisted = await readObserversForScopes(
    tx,
    source,
    unique,
    maxParameters
  );
  if (persisted.length === 0) {
    return [];
  }
  const prepared = prepareRecording(
    source,
    events,
    unique,
    persisted,
    recordedAt
  );
  if (prepared.eventRows.length === 0) {
    return [];
  }
  for (const batch of rowBatches(
    prepared.eventRows,
    EVENT_INSERT_COLUMNS,
    maxParameters
  )) {
    await tx.insert(marblesEvents).values(batch);
  }
  for (const batch of rowBatches(
    prepared.receiverRows,
    RECEIVER_INSERT_COLUMNS,
    maxParameters
  )) {
    await tx.insert(marblesEventReceivers).values(batch);
  }
  for (const batch of rowBatches(
    prepared.deliveryRows,
    DELIVERY_INSERT_COLUMNS,
    maxParameters
  )) {
    await tx.insert(marblesEventDeliveries).values(batch);
  }
  return prepared.woken;
}

export interface DatabaseDeliveryStoreOptions {
  readonly database: StoreDatabase;
  readonly maxParameters?: number;
  readonly onWake?: (receiver: string) => void;
  readonly ownerId?: string;
  readonly scope: string;
}

export class DatabaseDeliveryStore implements DeliveryStore {
  readonly #db: StoreDatabase;
  readonly #scope: string;
  readonly #ownerId: string;
  readonly #maxParameters: number;
  readonly #onWake: ((receiver: string) => void) | undefined;
  #leaseId: string | undefined;

  readonly #recording: "batch" | "transaction";

  constructor(
    options: DatabaseDeliveryStoreOptions,
    recording: "batch" | "transaction" = "batch"
  ) {
    this.#recording = recording;
    assertEventScope(options.scope);
    this.#db = options.database;
    this.#scope = options.scope;
    this.#ownerId = options.ownerId ?? crypto.randomUUID();
    this.#maxParameters = resolveMaxParameters(options.maxParameters);
    this.#onWake = options.onWake;
  }

  async claimLease(now: number, ttlMs: number): Promise<LeaseResult> {
    assertLeaseTtl(ttlMs);
    const nextLeaseId = crypto.randomUUID();
    const expiresAt = now + ttlMs;
    const [claimed, current] = (await runBatch(this.#db, [
      this.#db
        .insert(marblesDeliveryLeases)
        .values({
          claimedAt: now,
          expiresAt,
          leaseId: nextLeaseId,
          ownerId: this.#ownerId,
          scope: this.#scope,
        })
        .onConflictDoUpdate({
          set: {
            claimedAt: sql`excluded.claimed_at`,
            expiresAt: sql`excluded.expires_at`,
            leaseId: sql`excluded.lease_id`,
            ownerId: sql`excluded.owner_id`,
          },
          setWhere: or(
            eq(marblesDeliveryLeases.ownerId, this.#ownerId),
            lte(marblesDeliveryLeases.expiresAt, now)
          ),
          target: marblesDeliveryLeases.scope,
        })
        .returning({
          claimedAt: marblesDeliveryLeases.claimedAt,
          expiresAt: marblesDeliveryLeases.expiresAt,
          leaseId: marblesDeliveryLeases.leaseId,
          ownerId: marblesDeliveryLeases.ownerId,
        }),
      this.#db
        .select({
          expiresAt: marblesDeliveryLeases.expiresAt,
          ownerId: marblesDeliveryLeases.ownerId,
        })
        .from(marblesDeliveryLeases)
        .where(eq(marblesDeliveryLeases.scope, this.#scope))
        .limit(1),
    ])) as [
      readonly Lease[],
      readonly { readonly expiresAt: number; readonly ownerId: string }[],
    ];
    const [won] = claimed;
    if (won !== undefined) {
      this.#leaseId = won.leaseId;
      return { kind: "claimed", lease: won };
    }
    this.#leaseId = undefined;
    const [holder] = current;
    return {
      expiresAt: holder?.expiresAt ?? now,
      holder: holder?.ownerId ?? "another engine",
      kind: "held",
    };
  }

  async renewLease(now: number, ttlMs: number): Promise<Lease | null> {
    assertLeaseTtl(ttlMs);
    const leaseId = this.#leaseId;
    if (leaseId === undefined) {
      return null;
    }
    const [renewed] = await this.#db
      .update(marblesDeliveryLeases)
      .set({ expiresAt: now + ttlMs })
      .where(
        and(
          eq(marblesDeliveryLeases.scope, this.#scope),
          eq(marblesDeliveryLeases.ownerId, this.#ownerId),
          eq(marblesDeliveryLeases.leaseId, leaseId),
          gt(marblesDeliveryLeases.expiresAt, now)
        )
      )
      .returning({
        claimedAt: marblesDeliveryLeases.claimedAt,
        expiresAt: marblesDeliveryLeases.expiresAt,
        leaseId: marblesDeliveryLeases.leaseId,
        ownerId: marblesDeliveryLeases.ownerId,
      });
    if (renewed === undefined) {
      this.#leaseId = undefined;
      return null;
    }
    return renewed;
  }

  async releaseLease(): Promise<void> {
    const leaseId = this.#leaseId;
    if (leaseId === undefined) {
      return;
    }
    await this.#db
      .delete(marblesDeliveryLeases)
      .where(
        and(
          eq(marblesDeliveryLeases.scope, this.#scope),
          eq(marblesDeliveryLeases.ownerId, this.#ownerId),
          eq(marblesDeliveryLeases.leaseId, leaseId)
        )
      );
    this.#leaseId = undefined;
  }

  async record(
    source: string,
    events: readonly EventRecord[],
    receivers: readonly string[],
    recordedAt: number
  ): Promise<readonly string[]> {
    if (events.length === 0 || receivers.length === 0) {
      return [];
    }
    if (this.#recording === "transaction") {
      const woken = await writeTransaction(this.#db, (tx) =>
        recordInTransaction(
          tx,
          source,
          events,
          receivers,
          recordedAt,
          this.#maxParameters
        )
      );
      for (const receiver of woken) {
        this.#onWake?.(receiver);
      }
      return woken;
    }
    const unique = [...new Set(receivers)];
    const persisted = await readObserversForScopes(
      this.#db,
      source,
      unique,
      this.#maxParameters
    );
    if (persisted.length === 0) {
      return [];
    }
    const prepared = prepareRecording(
      source,
      events,
      unique,
      persisted,
      recordedAt
    );
    if (prepared.eventRows.length === 0) {
      return [];
    }
    const statements: BatchItem<"sqlite">[] = [
      ...rowBatches(
        prepared.eventRows,
        EVENT_INSERT_COLUMNS,
        this.#maxParameters
      ).map((batch) => this.#db.insert(marblesEvents).values(batch)),
      ...rowBatches(
        prepared.receiverRows,
        RECEIVER_INSERT_COLUMNS,
        this.#maxParameters
      ).map((batch) => this.#db.insert(marblesEventReceivers).values(batch)),
      ...rowBatches(
        prepared.deliveryRows,
        DELIVERY_INSERT_COLUMNS,
        this.#maxParameters
      ).map((batch) => this.#db.insert(marblesEventDeliveries).values(batch)),
    ];
    await runBatch(this.#db, statements);
    for (const receiver of prepared.woken) {
      this.#onWake?.(receiver);
    }
    return prepared.woken;
  }

  async addReceiver(
    target: DeliveryTarget,
    receiver: string,
    now: number
  ): Promise<boolean> {
    const leaseId = this.#leaseId;
    if (leaseId === undefined) {
      return false;
    }
    const held = leaseHeldSql(this.#scope, this.#ownerId, leaseId, now);
    const activeEvent = sql`exists (select 1 from ${marblesEvents} where ${marblesEvents.scope} = ${target.scope} and ${marblesEvents.id} = ${target.id} and ${marblesEvents.failedAt} is null)`;
    const noReceiver = sql`not exists (select 1 from ${marblesEventReceivers} where ${marblesEventReceivers.eventScope} = ${target.scope} and ${marblesEventReceivers.eventId} = ${target.id} and ${marblesEventReceivers.scope} = ${receiver})`;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const state = await this.#readAddReceiverState(
        target,
        receiver,
        leaseId,
        now
      );
      if (state.kind !== "ready") {
        return state.kind === "noop";
      }
      if (!state.synced) {
        const result = await this.#insertUnassignedReceiver(
          target,
          receiver,
          leaseId,
          now,
          held,
          activeEvent,
          noReceiver
        );
        if (result === "retry") {
          continue;
        }
        return result === "ok";
      }
      const matching = state.observers.filter((observer) =>
        matchesObserver(observer, state.event.source, state.event.type)
      );
      if (matching.length > 0) {
        return await this.#insertAssignedReceiver(
          target,
          receiver,
          state.event.source,
          matching,
          leaseId,
          now,
          held,
          activeEvent,
          noReceiver
        );
      }
      return await this.#insertAcceptedReceiver(
        target,
        receiver,
        leaseId,
        now,
        held,
        activeEvent,
        noReceiver
      );
    }
    return true;
  }

  async #readAddReceiverState(
    target: DeliveryTarget,
    receiver: string,
    leaseId: string,
    now: number
  ): Promise<
    | { readonly kind: "lost" | "noop" }
    | {
        readonly event: {
          readonly source: string;
          readonly type: string;
        };
        readonly kind: "ready";
        readonly observers: readonly PersistedObserver[];
        readonly synced: boolean;
      }
  > {
    const [
      eventRows,
      existingReceivers,
      syncedRows,
      receiverObservers,
      leaseRows,
    ] = (await runBatch(this.#db, [
      this.#db
        .select({
          failedAt: marblesEvents.failedAt,
          source: marblesEvents.source,
          type: marblesEvents.type,
        })
        .from(marblesEvents)
        .where(
          and(
            eq(marblesEvents.scope, target.scope),
            eq(marblesEvents.id, target.id)
          )
        )
        .limit(1),
      this.#db
        .select({ scope: marblesEventReceivers.scope })
        .from(marblesEventReceivers)
        .where(
          and(
            eq(marblesEventReceivers.eventScope, target.scope),
            eq(marblesEventReceivers.eventId, target.id),
            eq(marblesEventReceivers.scope, receiver)
          )
        )
        .limit(1),
      this.#db
        .select({ scope: marblesObserverScopes.scope })
        .from(marblesObserverScopes)
        .where(eq(marblesObserverScopes.scope, receiver))
        .limit(1),
      this.#db
        .select({
          name: marblesObservers.name,
          scope: marblesObservers.scope,
          source: marblesObservers.source,
          types: marblesObservers.types,
        })
        .from(marblesObservers)
        .where(eq(marblesObservers.scope, receiver)),
      selectLeaseHeld(this.#db, this.#scope, this.#ownerId, leaseId, now),
    ])) as [
      readonly {
        readonly failedAt: number | null;
        readonly source: string;
        readonly type: string;
      }[],
      readonly { readonly scope: string }[],
      readonly { readonly scope: string }[],
      readonly PersistedObserver[],
      readonly { readonly leaseId: string }[],
    ];
    if (leaseRows.length === 0) {
      this.#leaseId = undefined;
      return { kind: "lost" };
    }
    const [eventRow] = eventRows;
    if (
      eventRow === undefined ||
      eventRow.failedAt !== null ||
      existingReceivers.length > 0
    ) {
      return { kind: "noop" };
    }
    return {
      event: { source: eventRow.source, type: eventRow.type },
      kind: "ready",
      observers: receiverObservers,
      synced: syncedRows.length > 0 || receiverObservers.length > 0,
    };
  }

  async #insertUnassignedReceiver(
    target: DeliveryTarget,
    receiver: string,
    leaseId: string,
    now: number,
    held: SQL,
    activeEvent: SQL,
    noReceiver: SQL
  ): Promise<"lost" | "ok" | "retry"> {
    const [inserted, nowSynced, nowObservers, leaseAfter] = (await runBatch(
      this.#db,
      [
        this.#db.all<{ readonly scope: string }>(
          sql`insert into ${marblesEventReceivers} (event_scope, event_id, scope, state, received_at) select ${target.scope}, ${target.id}, ${receiver}, 'unassigned', ${now} where ${held} and ${activeEvent} and ${noReceiver} and not exists (select 1 from ${marblesObserverScopes} where ${marblesObserverScopes.scope} = ${receiver}) and not exists (select 1 from ${marblesObservers} where ${marblesObservers.scope} = ${receiver}) on conflict do nothing returning scope`
        ),
        this.#db
          .select({ scope: marblesObserverScopes.scope })
          .from(marblesObserverScopes)
          .where(eq(marblesObserverScopes.scope, receiver))
          .limit(1),
        this.#db
          .select({ name: marblesObservers.name })
          .from(marblesObservers)
          .where(eq(marblesObservers.scope, receiver))
          .limit(1),
        selectLeaseHeld(this.#db, this.#scope, this.#ownerId, leaseId, now),
      ]
    )) as [
      readonly { readonly scope: string }[],
      readonly { readonly scope: string }[],
      readonly { readonly name: string }[],
      readonly { readonly leaseId: string }[],
    ];
    if (leaseAfter.length === 0) {
      this.#leaseId = undefined;
      return "lost";
    }
    if (
      inserted.length === 0 &&
      (nowSynced.length > 0 || nowObservers.length > 0)
    ) {
      return "retry";
    }
    return "ok";
  }

  async #insertAssignedReceiver(
    target: DeliveryTarget,
    receiver: string,
    source: string,
    matching: readonly PersistedObserver[],
    leaseId: string,
    now: number,
    held: SQL,
    activeEvent: SQL,
    noReceiver: SQL
  ): Promise<boolean> {
    const statements: BatchItem<"sqlite">[] = [];
    const deliveryInserts = matching.map((observer) => ({
      attempts: 0,
      eventId: target.id,
      eventScope: target.scope,
      failedAt: null,
      lastError: null,
      observer: observer.name,
      retryAt: null,
      scope: receiver,
      source,
      status: "pending" as const,
    }));
    for (const batch of rowBatches(
      deliveryInserts,
      DELIVERY_INSERT_COLUMNS,
      this.#maxParameters,
      12
    )) {
      const values = sql.join(
        batch.map(
          (row) =>
            sql`(${row.eventScope}, ${row.eventId}, ${row.scope}, ${row.source}, ${row.observer}, ${row.status}, ${row.attempts}, ${row.retryAt}, ${row.failedAt}, ${row.lastError})`
        ),
        sql`, `
      );
      statements.push(
        this.#db.run(
          sql`with v(event_scope, event_id, scope, source, observer, status, attempts, retry_at, failed_at, last_error) as (values ${values}) insert or ignore into ${marblesEventDeliveries} (event_scope, event_id, scope, source, observer, status, attempts, retry_at, failed_at, last_error) select event_scope, event_id, scope, source, observer, status, attempts, retry_at, failed_at, last_error from v where ${held} and ${activeEvent} and ${noReceiver}`
        )
      );
    }
    const receiverIndex = statements.length;
    statements.push(
      this.#db.all<{ readonly scope: string }>(
        sql`insert into ${marblesEventReceivers} (event_scope, event_id, scope, state, received_at) select ${target.scope}, ${target.id}, ${receiver}, 'assigned', ${now} where ${held} and ${activeEvent} and ${noReceiver} on conflict do nothing returning scope`
      )
    );
    const leaseIndex = statements.length;
    statements.push(
      selectLeaseHeld(this.#db, this.#scope, this.#ownerId, leaseId, now)
    );
    const results = await runBatch(this.#db, statements);
    const leaseAfter = results[leaseIndex] as readonly {
      readonly leaseId: string;
    }[];
    if (leaseAfter.length === 0) {
      this.#leaseId = undefined;
      return false;
    }
    const insertedReceiver = results[receiverIndex] as readonly {
      readonly scope: string;
    }[];
    if (insertedReceiver.length > 0) {
      this.#onWake?.(receiver);
    }
    return true;
  }

  async #insertAcceptedReceiver(
    target: DeliveryTarget,
    receiver: string,
    leaseId: string,
    now: number,
    held: SQL,
    activeEvent: SQL,
    noReceiver: SQL
  ): Promise<boolean> {
    const statements: BatchItem<"sqlite">[] = [
      this.#db.run(
        sql`insert into ${marblesEventReceivers} (event_scope, event_id, scope, state, received_at) select ${target.scope}, ${target.id}, ${receiver}, 'accepted', ${now} where ${held} and ${activeEvent} and ${noReceiver} on conflict do nothing`
      ),
      ...targetSettlementStatements(this.#db, target, held, now),
      selectLeaseHeld(this.#db, this.#scope, this.#ownerId, leaseId, now),
    ];
    const results = await runBatch(this.#db, statements);
    const leaseAfter = results.at(-1) as readonly {
      readonly leaseId: string;
    }[];
    if (leaseAfter.length === 0) {
      this.#leaseId = undefined;
      return false;
    }
    return true;
  }

  async claimNext(key: ObserverKey, now: number): Promise<ClaimResult> {
    const leaseId = this.#leaseId;
    if (leaseId === undefined) {
      return { kind: "unclaimed" };
    }
    const held = leaseHeldSql(this.#scope, this.#ownerId, leaseId, now);
    const dueCondition = or(
      eq(marblesEventDeliveries.status, "pending"),
      and(
        eq(marblesEventDeliveries.status, "retry"),
        lte(marblesEventDeliveries.retryAt, now)
      )
    );
    const nextEventPair = sql`(select d.event_scope, d.event_id from ${marblesEventDeliveries} d inner join ${marblesEvents} e on e.scope = d.event_scope and e.id = d.event_id where d.scope = ${this.#scope} and d.source = ${key.source} and d.observer = ${key.name} and e.failed_at is null and (d.status = 'pending' or (d.status = 'retry' and d.retry_at <= ${now})) order by e.recorded_at asc, e.sequence asc limit 1)`;

    const [claimedRows, leaseRows, retryRows] = (await runBatch(this.#db, [
      this.#db
        .update(marblesEventDeliveries)
        .set({
          attempts: sql`${marblesEventDeliveries.attempts} + 1`,
          retryAt: null,
          status: "running",
        })
        .where(
          and(
            eq(marblesEventDeliveries.scope, this.#scope),
            eq(marblesEventDeliveries.source, key.source),
            eq(marblesEventDeliveries.observer, key.name),
            dueCondition,
            sql`(${marblesEventDeliveries.eventScope}, ${marblesEventDeliveries.eventId}) = ${nextEventPair}`,
            held
          )
        )
        .returning({
          attempts: marblesEventDeliveries.attempts,
          eventId: marblesEventDeliveries.eventId,
          eventScope: marblesEventDeliveries.eventScope,
        }),
      selectLeaseHeld(this.#db, this.#scope, this.#ownerId, leaseId, now),
      this.#db
        .select({
          nextRetryAt: sql<
            number | null
          >`min(${marblesEventDeliveries.retryAt})`,
        })
        .from(marblesEventDeliveries)
        .innerJoin(
          marblesEvents,
          and(
            eq(marblesEvents.scope, marblesEventDeliveries.eventScope),
            eq(marblesEvents.id, marblesEventDeliveries.eventId)
          )
        )
        .where(
          and(
            eq(marblesEventDeliveries.scope, this.#scope),
            eq(marblesEventDeliveries.source, key.source),
            eq(marblesEventDeliveries.observer, key.name),
            eq(marblesEventDeliveries.status, "retry"),
            isNull(marblesEvents.failedAt)
          )
        ),
    ])) as [
      readonly {
        readonly attempts: number;
        readonly eventId: string;
        readonly eventScope: string;
      }[],
      readonly { readonly leaseId: string }[],
      readonly { readonly nextRetryAt: number | null }[],
    ];

    const [claimed] = claimedRows;
    if (claimed !== undefined) {
      const [eventRow] = await this.#db
        .select({
          data: marblesEvents.data,
          id: marblesEvents.id,
          payloadVersion: marblesEvents.payloadVersion,
          scope: marblesEvents.scope,
          timestamp: marblesEvents.timestamp,
          type: marblesEvents.type,
        })
        .from(marblesEvents)
        .where(
          and(
            eq(marblesEvents.scope, claimed.eventScope),
            eq(marblesEvents.id, claimed.eventId)
          )
        )
        .limit(1);
      if (eventRow === undefined) {
        return { kind: "unclaimed" };
      }
      if (eventRow.payloadVersion !== null && eventRow.payloadVersion !== 1) {
        await this.recordOutcome(
          key,
          { id: claimed.eventId, scope: claimed.eventScope },
          {
            error: "Unsupported event payload version",
            failedAt: now,
            kind: "failed",
          },
          now
        );
        return { kind: "idle", nextRetryAt: now };
      }
      const event: EventRecord = {
        data: structuredClone(eventRow.data as EventRecordData),
        id: eventRow.id,
        scope: eventRow.scope,
        timestamp: eventRow.timestamp,
        type: eventRow.type,
      };
      return {
        attempts: claimed.attempts,
        event,
        id: event.id,
        kind: "claimed",
        scope: event.scope,
      };
    }

    if (leaseRows.length === 0) {
      this.#leaseId = undefined;
      return { kind: "unclaimed" };
    }
    return {
      kind: "idle",
      nextRetryAt: retryRows[0]?.nextRetryAt ?? null,
    };
  }

  async releaseClaim(
    key: ObserverKey,
    target: DeliveryTarget,
    attempts: number,
    now: number
  ): Promise<boolean> {
    const leaseId = this.#leaseId;
    if (leaseId === undefined) {
      return false;
    }
    const held = leaseHeldSql(this.#scope, this.#ownerId, leaseId, now);
    const restoredAttempts = Math.max(0, attempts - 1);
    const [, leaseRows] = (await runBatch(this.#db, [
      this.#db
        .update(marblesEventDeliveries)
        .set({
          attempts: restoredAttempts,
          retryAt: restoredAttempts === 0 ? null : now,
          status: restoredAttempts === 0 ? "pending" : "retry",
        })
        .where(
          and(
            eq(marblesEventDeliveries.eventScope, target.scope),
            eq(marblesEventDeliveries.eventId, target.id),
            eq(marblesEventDeliveries.scope, this.#scope),
            eq(marblesEventDeliveries.source, key.source),
            eq(marblesEventDeliveries.observer, key.name),
            eq(marblesEventDeliveries.status, "running"),
            eq(marblesEventDeliveries.attempts, attempts),
            held
          )
        ),
      selectLeaseHeld(this.#db, this.#scope, this.#ownerId, leaseId, now),
    ])) as [unknown, readonly { readonly leaseId: string }[]];

    if (leaseRows.length === 0) {
      this.#leaseId = undefined;
      return false;
    }
    return true;
  }

  async recordOutcome(
    key: ObserverKey,
    target: DeliveryTarget,
    outcome: OutcomeInput,
    now: number
  ): Promise<boolean> {
    const leaseId = this.#leaseId;
    if (leaseId === undefined) {
      return false;
    }
    const held = leaseHeldSql(this.#scope, this.#ownerId, leaseId, now);
    const targetDelivery = and(
      eq(marblesEventDeliveries.eventScope, target.scope),
      eq(marblesEventDeliveries.eventId, target.id),
      eq(marblesEventDeliveries.scope, this.#scope),
      eq(marblesEventDeliveries.source, key.source),
      eq(marblesEventDeliveries.observer, key.name),
      eq(marblesEventDeliveries.status, "running"),
      held
    );

    if (outcome.kind === "retry") {
      const [, leaseRows] = (await runBatch(this.#db, [
        this.#db
          .update(marblesEventDeliveries)
          .set({
            lastError: outcome.error,
            retryAt: outcome.retryAt,
            status: "retry",
          })
          .where(targetDelivery),
        selectLeaseHeld(this.#db, this.#scope, this.#ownerId, leaseId, now),
      ])) as [unknown, readonly { readonly leaseId: string }[]];
      if (leaseRows.length === 0) {
        this.#leaseId = undefined;
        return false;
      }
      return true;
    }

    const updateDelivery =
      outcome.kind === "succeeded"
        ? this.#db
            .update(marblesEventDeliveries)
            .set({
              retryAt: null,
              status: "succeeded",
            })
            .where(targetDelivery)
        : this.#db
            .update(marblesEventDeliveries)
            .set({
              failedAt: outcome.failedAt,
              lastError: outcome.error,
              retryAt: null,
              status: "failed",
            })
            .where(targetDelivery);

    const acceptReceiver = this.#db
      .update(marblesEventReceivers)
      .set({ state: "accepted" })
      .where(
        and(
          eq(marblesEventReceivers.eventScope, target.scope),
          eq(marblesEventReceivers.eventId, target.id),
          eq(marblesEventReceivers.scope, this.#scope),
          eq(marblesEventReceivers.state, "assigned"),
          sql`not exists (select 1 from ${marblesEventDeliveries} d where d.event_scope = ${target.scope} and d.event_id = ${target.id} and d.scope = ${this.#scope} and d.status not in ('succeeded', 'failed'))`,
          held
        )
      );

    const statements: BatchItem<"sqlite">[] = [
      updateDelivery,
      acceptReceiver,
      ...targetSettlementStatements(this.#db, target, held, now),
      selectLeaseHeld(this.#db, this.#scope, this.#ownerId, leaseId, now),
    ];
    const results = await runBatch(this.#db, statements);
    const leaseRows = results.at(-1) as readonly { readonly leaseId: string }[];
    if (leaseRows.length === 0) {
      this.#leaseId = undefined;
      return false;
    }
    return true;
  }

  async #registrationMode(incremental: boolean) {
    const mode = incremental ? "incremental" : "catalog";
    const [owner] = await this.#db
      .select({ registration: marblesObserverScopes.registration })
      .from(marblesObserverScopes)
      .where(eq(marblesObserverScopes.scope, this.#scope));
    if (owner && (owner.registration ?? "catalog") !== mode) {
      throw new Error("This scope belongs to a different observer catalog");
    }
    return mode;
  }
  #catalogStatements(
    declared: readonly ObserverDeclaration[],
    mode: string,
    now: number,
    held: SQL,
    recover: boolean
  ): BatchItem<"sqlite">[] {
    const statements: BatchItem<"sqlite">[] = [];
    statements.push(
      this.#db
        .delete(marblesObservers)
        .where(and(eq(marblesObservers.scope, this.#scope), held))
    );
    for (const batch of rowBatches(
      declared,
      OBSERVER_INSERT_COLUMNS,
      this.#maxParameters,
      4
    )) {
      const values = sql.join(
        batch.map(
          (observer) =>
            sql`(${this.#scope}, ${observer.source}, ${observer.name}, ${observer.types === null ? null : JSON.stringify(observer.types)})`
        ),
        sql`, `
      );
      statements.push(
        this.#db.run(
          sql`with v(scope, source, name, types) as (values ${values}) insert into ${marblesObservers} (scope, source, name, types) select scope, source, name, types from v where ${held}`
        )
      );
    }
    statements.push(
      this.#db.run(
        sql`insert into ${marblesObserverScopes} (scope, synced_at, registration) select ${this.#scope}, ${now}, ${mode} where ${held} on conflict (scope) do update set synced_at = excluded.synced_at`
      )
    );
    if (recover) {
      statements.push(
        this.#db
          .update(marblesEventDeliveries)
          .set({
            failedAt: now,
            lastError: ABANDONED_DELIVERY_ERROR,
            retryAt: null,
            status: "failed",
          })
          .where(
            and(
              eq(marblesEventDeliveries.scope, this.#scope),
              eq(marblesEventDeliveries.status, "running"),
              sql`exists (select 1 from ${marblesEventReceivers} r inner join ${marblesEvents} e on e.scope = r.event_scope and e.id = r.event_id where r.event_scope = ${marblesEventDeliveries.eventScope} and r.event_id = ${marblesEventDeliveries.eventId} and r.scope = ${marblesEventDeliveries.scope} and r.state = 'assigned' and e.failed_at is null)`,
              held
            )
          )
      );
    }
    statements.push(
      this.#db
        .delete(marblesEventDeliveries)
        .where(
          and(
            eq(marblesEventDeliveries.scope, this.#scope),
            sql`${marblesEventDeliveries.status} != 'failed'`,
            sql`exists (select 1 from ${marblesEventReceivers} r inner join ${marblesEvents} e on e.scope = r.event_scope and e.id = r.event_id where r.event_scope = ${marblesEventDeliveries.eventScope} and r.event_id = ${marblesEventDeliveries.eventId} and r.scope = ${marblesEventDeliveries.scope} and r.state = 'assigned' and e.failed_at is null)`,
            sql`not exists (select 1 from ${marblesObservers} o where o.scope = ${marblesEventDeliveries.scope} and o.source = ${marblesEventDeliveries.source} and o.name = ${marblesEventDeliveries.observer})`,
            held
          )
        )
    );
    return statements;
  }

  async syncObservers(
    declared: readonly ObserverDeclaration[],
    now: number,
    recover = true,
    incremental = false
  ): Promise<boolean> {
    const leaseId = this.#leaseId;
    if (leaseId === undefined) {
      return false;
    }
    const held = leaseHeldSql(this.#scope, this.#ownerId, leaseId, now);

    const mode = await this.#registrationMode(incremental);
    for (let pass = 0; pass < 3; pass += 1) {
      const unassigned = await this.#db
        .select({
          eventId: marblesEventReceivers.eventId,
          eventScope: marblesEventReceivers.eventScope,
          source: marblesEvents.source,
          type: marblesEvents.type,
        })
        .from(marblesEventReceivers)
        .innerJoin(
          marblesEvents,
          and(
            eq(marblesEvents.scope, marblesEventReceivers.eventScope),
            eq(marblesEvents.id, marblesEventReceivers.eventId)
          )
        )
        .where(
          and(
            eq(marblesEventReceivers.scope, this.#scope),
            eq(marblesEventReceivers.state, "unassigned"),
            isNull(marblesEvents.failedAt)
          )
        );

      const unassignedDeliveries: (typeof marblesEventDeliveries.$inferInsert)[] =
        [];
      const assignedTargets: DeliveryTarget[] = [];
      const acceptedTargets: DeliveryTarget[] = [];
      for (const row of unassigned) {
        const matching = declared.filter((observer) =>
          matchesObserver(observer, row.source, row.type)
        );
        if (matching.length > 0) {
          assignedTargets.push({ id: row.eventId, scope: row.eventScope });
          for (const observer of matching) {
            unassignedDeliveries.push({
              attempts: 0,
              eventId: row.eventId,
              eventScope: row.eventScope,
              failedAt: null,
              lastError: null,
              observer: observer.name,
              retryAt: null,
              scope: this.#scope,
              source: row.source,
              status: "pending",
            });
          }
        } else {
          acceptedTargets.push({ id: row.eventId, scope: row.eventScope });
        }
      }

      const statements: BatchItem<"sqlite">[] = [];
      if (pass === 0) {
        statements.push(
          ...this.#catalogStatements(declared, mode, now, held, recover)
        );
      }

      for (const batch of rowBatches(
        unassignedDeliveries,
        DELIVERY_INSERT_COLUMNS,
        this.#maxParameters,
        4
      )) {
        const values = sql.join(
          batch.map(
            (row) =>
              sql`(${row.eventScope}, ${row.eventId}, ${row.scope}, ${row.source}, ${row.observer}, ${row.status}, ${row.attempts}, ${row.retryAt}, ${row.failedAt}, ${row.lastError})`
          ),
          sql`, `
        );
        statements.push(
          this.#db.run(
            sql`with v(event_scope, event_id, scope, source, observer, status, attempts, retry_at, failed_at, last_error) as (values ${values}) insert or ignore into ${marblesEventDeliveries} (event_scope, event_id, scope, source, observer, status, attempts, retry_at, failed_at, last_error) select v.event_scope, v.event_id, v.scope, v.source, v.observer, v.status, v.attempts, v.retry_at, v.failed_at, v.last_error from v where ${held} and exists (select 1 from ${marblesEventReceivers} r where r.event_scope = v.event_scope and r.event_id = v.event_id and r.scope = v.scope and r.state = 'unassigned')`
          )
        );
      }
      for (const batch of rowBatches(
        assignedTargets,
        2,
        this.#maxParameters,
        6
      )) {
        const pairs = sql.join(
          batch.map((target) => sql`(${target.scope}, ${target.id})`),
          sql`, `
        );
        statements.push(
          this.#db.run(
            sql`update ${marblesEventReceivers} set state = 'assigned' where ${marblesEventReceivers.scope} = ${this.#scope} and ${marblesEventReceivers.state} = 'unassigned' and (${marblesEventReceivers.eventScope}, ${marblesEventReceivers.eventId}) in (values ${pairs}) and ${held}`
          )
        );
      }
      for (const batch of rowBatches(
        acceptedTargets,
        2,
        this.#maxParameters,
        6
      )) {
        const pairs = sql.join(
          batch.map((target) => sql`(${target.scope}, ${target.id})`),
          sql`, `
        );
        statements.push(
          this.#db.run(
            sql`update ${marblesEventReceivers} set state = 'accepted' where ${marblesEventReceivers.scope} = ${this.#scope} and ${marblesEventReceivers.state} = 'unassigned' and (${marblesEventReceivers.eventScope}, ${marblesEventReceivers.eventId}) in (values ${pairs}) and ${held}`
          )
        );
      }

      statements.push(
        this.#db
          .update(marblesEventReceivers)
          .set({ state: "accepted" })
          .where(
            and(
              eq(marblesEventReceivers.scope, this.#scope),
              eq(marblesEventReceivers.state, "assigned"),
              sql`not exists (select 1 from ${marblesEventDeliveries} d where d.event_scope = ${marblesEventReceivers.eventScope} and d.event_id = ${marblesEventReceivers.eventId} and d.scope = ${marblesEventReceivers.scope} and d.status not in ('succeeded', 'failed'))`,
              held
            )
          )
      );

      statements.push(
        this.#db
          .update(marblesEvents)
          .set({ failedAt: now })
          .where(
            and(
              isNull(marblesEvents.failedAt),
              sql`exists (select 1 from ${marblesEventReceivers} r where r.event_scope = ${marblesEvents.scope} and r.event_id = ${marblesEvents.id} and r.scope = ${this.#scope})`,
              sql`not exists (select 1 from ${marblesEventReceivers} r where r.event_scope = ${marblesEvents.scope} and r.event_id = ${marblesEvents.id} and r.state != 'accepted')`,
              sql`exists (select 1 from ${marblesEventDeliveries} d where d.event_scope = ${marblesEvents.scope} and d.event_id = ${marblesEvents.id} and d.status = 'failed')`,
              held
            )
          )
      );

      statements.push(
        this.#db
          .delete(marblesEventDeliveries)
          .where(
            and(
              sql`exists (select 1 from ${marblesEvents} e where e.scope = ${marblesEventDeliveries.eventScope} and e.id = ${marblesEventDeliveries.eventId} and e.failed_at is null)`,
              sql`exists (select 1 from ${marblesEventReceivers} r where r.event_scope = ${marblesEventDeliveries.eventScope} and r.event_id = ${marblesEventDeliveries.eventId} and r.scope = ${this.#scope})`,
              sql`not exists (select 1 from ${marblesEventReceivers} r where r.event_scope = ${marblesEventDeliveries.eventScope} and r.event_id = ${marblesEventDeliveries.eventId} and r.state != 'accepted')`,
              sql`not exists (select 1 from ${marblesEventDeliveries} d where d.event_scope = ${marblesEventDeliveries.eventScope} and d.event_id = ${marblesEventDeliveries.eventId} and d.status = 'failed')`,
              held
            )
          )
      );

      statements.push(
        this.#db
          .delete(marblesEventReceivers)
          .where(
            and(
              sql`exists (select 1 from ${marblesEvents} e where e.scope = ${marblesEventReceivers.eventScope} and e.id = ${marblesEventReceivers.eventId} and e.failed_at is null)`,
              sql`exists (select 1 from ${marblesEventReceivers} r where r.event_scope = ${marblesEventReceivers.eventScope} and r.event_id = ${marblesEventReceivers.eventId} and r.scope = ${this.#scope})`,
              sql`not exists (select 1 from ${marblesEventReceivers} r where r.event_scope = ${marblesEventReceivers.eventScope} and r.event_id = ${marblesEventReceivers.eventId} and r.state != 'accepted')`,
              sql`not exists (select 1 from ${marblesEventDeliveries} d where d.event_scope = ${marblesEventReceivers.eventScope} and d.event_id = ${marblesEventReceivers.eventId} and d.status = 'failed')`,
              held
            )
          )
      );

      statements.push(
        this.#db
          .delete(marblesEvents)
          .where(
            and(
              isNull(marblesEvents.failedAt),
              sql`not exists (select 1 from ${marblesEventReceivers} r where r.event_scope = ${marblesEvents.scope} and r.event_id = ${marblesEvents.id})`,
              held
            )
          )
      );

      const remainingIndex = statements.length;
      statements.push(
        this.#db
          .select({ eventId: marblesEventReceivers.eventId })
          .from(marblesEventReceivers)
          .innerJoin(
            marblesEvents,
            and(
              eq(marblesEvents.scope, marblesEventReceivers.eventScope),
              eq(marblesEvents.id, marblesEventReceivers.eventId)
            )
          )
          .where(
            and(
              eq(marblesEventReceivers.scope, this.#scope),
              eq(marblesEventReceivers.state, "unassigned"),
              isNull(marblesEvents.failedAt)
            )
          )
          .limit(1)
      );

      const leaseIndex = statements.length;
      statements.push(
        selectLeaseHeld(this.#db, this.#scope, this.#ownerId, leaseId, now)
      );

      const results = await runBatch(this.#db, statements);
      const leaseRows = results[leaseIndex] as readonly {
        readonly leaseId: string;
      }[];
      if (leaseRows.length === 0) {
        this.#leaseId = undefined;
        return false;
      }
      const remaining = results[remainingIndex] as readonly {
        readonly eventId: string;
      }[];
      if (remaining.length === 0) {
        return true;
      }
    }
    return true;
  }

  async pruneFailed(before: number, now?: number): Promise<number> {
    const fallbackNow = now ?? Date.now();
    const expiredReceiverWhere = and(
      sql`${marblesEventReceivers.state} != 'accepted'`,
      isNotNull(marblesEventReceivers.receivedAt),
      lte(marblesEventReceivers.receivedAt, before),
      or(
        eq(marblesEventReceivers.eventScope, this.#scope),
        eq(marblesEventReceivers.scope, this.#scope)
      ),
      sql`exists (select 1 from ${marblesEvents} e where e.scope = ${marblesEventReceivers.eventScope} and e.id = ${marblesEventReceivers.eventId} and e.failed_at is null)`,
      sql`not exists (select 1 from ${marblesEventDeliveries} d where d.event_scope = ${marblesEventReceivers.eventScope} and d.event_id = ${marblesEventReceivers.eventId} and d.scope = ${marblesEventReceivers.scope} and (d.status != 'pending' or d.attempts > 0))`
    );

    const results = await runBatch(this.#db, [
      this.#db
        .delete(marblesEventDeliveries)
        .where(
          and(
            eq(marblesEventDeliveries.eventScope, this.#scope),
            sql`exists (select 1 from ${marblesEvents} e where e.scope = ${marblesEventDeliveries.eventScope} and e.id = ${marblesEventDeliveries.eventId} and e.failed_at is not null and e.failed_at <= ${before})`
          )
        ),
      this.#db
        .delete(marblesEventReceivers)
        .where(
          and(
            eq(marblesEventReceivers.eventScope, this.#scope),
            sql`exists (select 1 from ${marblesEvents} e where e.scope = ${marblesEventReceivers.eventScope} and e.id = ${marblesEventReceivers.eventId} and e.failed_at is not null and e.failed_at <= ${before})`
          )
        ),
      this.#db
        .delete(marblesEvents)
        .where(
          and(
            eq(marblesEvents.scope, this.#scope),
            isNotNull(marblesEvents.failedAt),
            lte(marblesEvents.failedAt, before)
          )
        )
        .returning({ id: marblesEvents.id }),
      this.#db
        .delete(marblesEventDeliveries)
        .where(
          sql`exists (select 1 from ${marblesEventReceivers} r where r.event_scope = ${marblesEventDeliveries.eventScope} and r.event_id = ${marblesEventDeliveries.eventId} and r.scope = ${marblesEventDeliveries.scope} and r.state != 'accepted' and r.received_at is not null and r.received_at <= ${before} and (r.event_scope = ${this.#scope} or r.scope = ${this.#scope}) and exists (select 1 from ${marblesEvents} e where e.scope = r.event_scope and e.id = r.event_id and e.failed_at is null) and not exists (select 1 from ${marblesEventDeliveries} d2 where d2.event_scope = r.event_scope and d2.event_id = r.event_id and d2.scope = r.scope and (d2.status != 'pending' or d2.attempts > 0)))`
        ),
      this.#db
        .delete(marblesEventReceivers)
        .where(expiredReceiverWhere)
        .returning({
          eventId: marblesEventReceivers.eventId,
          eventScope: marblesEventReceivers.eventScope,
        }),
      this.#db
        .update(marblesEvents)
        .set({
          failedAt: sql`coalesce((select max(d.failed_at) from ${marblesEventDeliveries} d where d.event_scope = ${marblesEvents.scope} and d.event_id = ${marblesEvents.id} and d.status = 'failed'), ${fallbackNow})`,
        })
        .where(
          and(
            isNull(marblesEvents.failedAt),
            sql`not exists (select 1 from ${marblesEventReceivers} r where r.event_scope = ${marblesEvents.scope} and r.event_id = ${marblesEvents.id} and r.state != 'accepted')`,
            sql`exists (select 1 from ${marblesEventDeliveries} d where d.event_scope = ${marblesEvents.scope} and d.event_id = ${marblesEvents.id} and d.status = 'failed')`,
            sql`coalesce((select max(d.failed_at) from ${marblesEventDeliveries} d where d.event_scope = ${marblesEvents.scope} and d.event_id = ${marblesEvents.id} and d.status = 'failed'), ${fallbackNow}) > ${before}`
          )
        ),
      this.#db
        .delete(marblesEventDeliveries)
        .where(
          and(
            sql`exists (select 1 from ${marblesEvents} e where e.scope = ${marblesEventDeliveries.eventScope} and e.id = ${marblesEventDeliveries.eventId} and e.failed_at is null)`,
            sql`not exists (select 1 from ${marblesEventReceivers} r where r.event_scope = ${marblesEventDeliveries.eventScope} and r.event_id = ${marblesEventDeliveries.eventId} and r.state != 'accepted')`
          )
        ),
      this.#db
        .delete(marblesEventReceivers)
        .where(
          and(
            sql`exists (select 1 from ${marblesEvents} e where e.scope = ${marblesEventReceivers.eventScope} and e.id = ${marblesEventReceivers.eventId} and e.failed_at is null)`,
            sql`not exists (select 1 from ${marblesEventReceivers} r where r.event_scope = ${marblesEventReceivers.eventScope} and r.event_id = ${marblesEventReceivers.eventId} and r.state != 'accepted')`
          )
        ),
      this.#db
        .delete(marblesEvents)
        .where(
          and(
            isNull(marblesEvents.failedAt),
            sql`not exists (select 1 from ${marblesEventReceivers} r where r.event_scope = ${marblesEvents.scope} and r.event_id = ${marblesEvents.id})`
          )
        ),
    ]);

    const deletedFailed = results[2] as readonly { readonly id: string }[];
    const deletedReceivers = results[4] as readonly {
      readonly eventId: string;
      readonly eventScope: string;
    }[];
    const prunedEvents = new Set(
      deletedReceivers.map((row) =>
        JSON.stringify([row.eventScope, row.eventId])
      )
    );
    return deletedFailed.length + prunedEvents.size;
  }

  failed(): Promise<readonly FailedDelivery[]> {
    return readFailedDeliveries(this.#db, this.#scope);
  }

  observers(): Promise<readonly PersistedObserver[]> {
    return readObservers(this.#db, this.#scope);
  }

  status(): Promise<ObserverStatus> {
    return readObserverStatus(this.#db, this.#scope);
  }
}

const readObservers = async (
  db: Pick<StoreDatabase, "select">,
  scope: string
): Promise<readonly PersistedObserver[]> => {
  const rows = await db
    .select({
      name: marblesObservers.name,
      scope: marblesObservers.scope,
      source: marblesObservers.source,
      types: marblesObservers.types,
    })
    .from(marblesObservers)
    .where(eq(marblesObservers.scope, scope))
    .orderBy(asc(marblesObservers.source), asc(marblesObservers.name));
  return rows.sort(byObserverKey);
};

async function readFailedDeliveries(
  db: Pick<StoreDatabase, "select">,
  scope: string
): Promise<readonly FailedDelivery[]> {
  const rows = await db
    .select({
      attempts: marblesEventDeliveries.attempts,
      eventFailedAt: marblesEvents.failedAt,
      eventId: marblesEventDeliveries.eventId,
      eventType: marblesEvents.type,
      failedAt: marblesEventDeliveries.failedAt,
      lastError: marblesEventDeliveries.lastError,
      observer: marblesEventDeliveries.observer,
      recordedAt: marblesEvents.recordedAt,
      scope: marblesEventDeliveries.scope,
      source: marblesEventDeliveries.source,
    })
    .from(marblesEventDeliveries)
    .innerJoin(
      marblesEvents,
      and(
        eq(marblesEvents.scope, marblesEventDeliveries.eventScope),
        eq(marblesEvents.id, marblesEventDeliveries.eventId)
      )
    )
    .where(
      and(
        eq(marblesEventDeliveries.scope, scope),
        eq(marblesEventDeliveries.status, "failed")
      )
    );
  return rows
    .map(
      (row): FailedDelivery => ({
        attempts: row.attempts,
        eventId: row.eventId,
        eventType: row.eventType,
        failedAt: row.failedAt ?? row.eventFailedAt ?? row.recordedAt,
        lastError: row.lastError ?? "failed",
        observer: row.observer,
        scope: row.scope,
        source: row.source,
      })
    )
    .sort(byFailedDelivery);
}

export async function readObserverStatus(
  database: Pick<StoreDatabase, "select">,
  scope: string
): Promise<ObserverStatus> {
  const [observers, failedDeliveries, tallies] = await Promise.all([
    readObservers(database, scope),
    readFailedDeliveries(database, scope),
    database
      .select({
        failed: sql<number>`sum(case when ${marblesEventDeliveries.status} = 'failed' then 1 else 0 end)`,
        observer: marblesEventDeliveries.observer,
        pending: sql<number>`sum(case when ${marblesEventDeliveries.status} not in ('succeeded', 'failed') then 1 else 0 end)`,
        source: marblesEventDeliveries.source,
      })
      .from(marblesEventDeliveries)
      .where(eq(marblesEventDeliveries.scope, scope))
      .groupBy(marblesEventDeliveries.source, marblesEventDeliveries.observer),
  ]);
  const counts = new Map<
    string,
    { readonly failed: number; readonly pending: number }
  >();
  for (const row of tallies) {
    counts.set(JSON.stringify([row.source, row.observer]), {
      failed: Number(row.failed ?? 0),
      pending: Number(row.pending ?? 0),
    });
  }
  const summarized: ObserverSummary[] = observers.map((observer) => ({
    ...(counts.get(JSON.stringify([observer.source, observer.name])) ?? {
      failed: 0,
      pending: 0,
    }),
    name: observer.name,
    source: observer.source,
    types: observer.types,
  }));
  return {
    failedDeliveries,
    observers: summarized,
  };
}

export class SqliteEventStore extends ScopedStore {
  readonly database: StoreDatabase;
  readonly #writes = new Turns("An event store cannot reenter its own write");
  readonly #maxParameters: number;
  readonly #onChange: ((scope: string) => void) | undefined;
  constructor(
    options: DatabaseDeliveryStoreOptions & {
      readonly onChange?: (scope: string) => void;
    }
  ) {
    if (
      (typeof options.database.batch !== "function" &&
        !commitEffects(options.database)) ||
      typeof options.database.transaction !== "function"
    ) {
      throw new TypeError(
        "SQLite event delivery requires batch and transaction support"
      );
    }
    super(new DatabaseDeliveryStore(options, "transaction"), options.scope);
    this.database = options.database;
    this.#onChange = options.onChange;
    this.#maxParameters = resolveMaxParameters(options.maxParameters);
  }
  override commit<W extends EventWrite>(write: W): Promise<CommitResult<W>> {
    return this.#writes.run(() => super.commit(write));
  }

  stage({ source, events, scope }: EventBatch) {
    return {
      commit: () => {
        if (events.length) {
          wakeScope(this.database, scope);
        }
        this.#onChange?.(scope);
      },
      persist: async (transaction: object) => {
        if (!events.length) {
          return;
        }
        await recordInTransaction(
          transaction as CommitTransaction,
          source,
          events,
          [scope],
          Date.now(),
          this.#maxParameters
        );
      },
    };
  }
}
