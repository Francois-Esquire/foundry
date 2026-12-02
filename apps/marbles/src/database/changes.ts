import { ownedEvents } from "@foundry/lib/plain-json";
import type { SqliteDatabase } from "@foundry/lib/sqlite";
import {
  and,
  asc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  min,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { batches, inList } from "~/database/lists";
import {
  marblesChangeLogs,
  marblesChanges,
  marblesDeliveryClaims,
  marblesObservers,
  marblesPropagations,
} from "~/database/tables";
import type { StoreDatabase } from "~/database/types";
import type {
  ChangeLog,
  ChangeQuery,
  CompactionBound,
  CompactionStep,
  LoggedChange,
  MoveOutcome,
  ObserverFailure,
  ObserverKey,
  ObserverMove,
  ObserverState,
  PropagateOutcome,
} from "~/lib/events/log";
import {
  APPEND_PRUNE_LIMIT,
  CHANGE_BATCH,
  CHANGE_RETENTION_MS,
  COMPACTION_STEP,
  unretainedFactError,
} from "~/lib/events/log";
import type { ObserveOrigin, PropagateInput } from "~/lib/events/orbit";
import { workspaceOf } from "~/lib/events/orbit";
import { EmitListeners } from "~/lib/events/records-gate";
import type { Fact } from "~/lib/events/source";

type CommitTransaction = Pick<SqliteDatabase, "insert">;
type ChangeTransaction = Parameters<
  Parameters<StoreDatabase["transaction"]>[0]
>[0];

const UNRETAINED_ELSEWHERE = sql`not exists (select 1 from ${marblesChanges} where ${marblesChanges}.origin_scope = ${marblesPropagations}.origin_scope and ${marblesChanges}.origin_position = ${marblesPropagations}.origin_position and ${marblesChanges}.scope != ${marblesPropagations}.scope)`;

function observerWhere(scope: string, key: ObserverKey) {
  return and(
    eq(marblesObservers.scope, scope),
    eq(marblesObservers.source, key.source),
    eq(marblesObservers.name, key.name)
  );
}

async function hasLiveInnerListenerIn(
  database: Pick<StoreDatabase, "select">,
  scope: string,
  source: string,
  seenSince: number
): Promise<boolean> {
  const [row] = await database
    .select({ name: marblesObservers.name })
    .from(marblesObservers)
    .where(
      and(
        eq(marblesObservers.scope, scope),
        eq(marblesObservers.source, source),
        inArray(marblesObservers.from, ["inner", "all"]),
        gte(marblesObservers.seenAt, seenSince)
      )
    )
    .limit(1);
  return row !== undefined;
}

async function removedOriginsIn(
  transaction: ChangeTransaction,
  scope: string,
  after: number,
  through: number
): Promise<Map<string, number[]>> {
  const rows = await transaction
    .select({
      originPosition: marblesChanges.originPosition,
      originScope: marblesChanges.originScope,
    })
    .from(marblesChanges)
    .where(
      and(
        eq(marblesChanges.scope, scope),
        gt(marblesChanges.position, after),
        lte(marblesChanges.position, through),
        isNotNull(marblesChanges.originScope),
        isNotNull(marblesChanges.originPosition)
      )
    );
  const byOrigin = new Map<string, Set<number>>();
  for (const row of rows) {
    if (row.originScope === null || row.originPosition === null) {
      continue;
    }
    let positions = byOrigin.get(row.originScope);
    if (positions === undefined) {
      positions = new Set<number>();
      byOrigin.set(row.originScope, positions);
    }
    positions.add(row.originPosition);
  }
  return new Map(
    [...byOrigin.entries()].map(([originScope, positions]) => [
      originScope,
      [...positions],
    ])
  );
}

async function prunePropagations(
  transaction: ChangeTransaction,
  scope: string,
  after: number,
  through: number,
  removedOrigins: ReadonlyMap<string, readonly number[]>
): Promise<void> {
  await transaction
    .delete(marblesPropagations)
    .where(
      and(
        eq(marblesPropagations.originScope, scope),
        gt(marblesPropagations.originPosition, after),
        lte(marblesPropagations.originPosition, through),
        UNRETAINED_ELSEWHERE
      )
    );
  for (const [originScope, positions] of removedOrigins) {
    if (originScope === scope) {
      continue;
    }
    const origin = await counterOf(transaction, originScope);
    const compactedPositions = positions.filter(
      (position) => position <= origin.compacted
    );
    for (const batch of batches(compactedPositions)) {
      await transaction
        .delete(marblesPropagations)
        .where(
          and(
            eq(marblesPropagations.originScope, originScope),
            inArray(marblesPropagations.originPosition, batch),
            UNRETAINED_ELSEWHERE
          )
        );
    }
  }
}

async function compactChanges(
  transaction: ChangeTransaction,
  scope: string,
  bound: CompactionBound
): Promise<CompactionStep> {
  for (const key of bound.registered) {
    await transaction
      .update(marblesObservers)
      .set({ seenAt: bound.now })
      .where(observerWhere(scope, key));
  }
  const head = await counterOf(transaction, scope);
  const [lowest] = await transaction
    .select({ position: min(marblesObservers.position) })
    .from(marblesObservers)
    .where(
      and(
        eq(marblesObservers.scope, scope),
        gte(marblesObservers.seenAt, bound.seenSince)
      )
    );
  const floor = Math.min(head.position, lowest?.position ?? head.position);
  const window = Math.min(
    floor,
    head.compacted + (bound.limit ?? COMPACTION_STEP)
  );
  if (window <= head.compacted) {
    return { done: true, removed: 0 };
  }
  const [young] = await transaction
    .select({ position: min(marblesChanges.position) })
    .from(marblesChanges)
    .where(
      and(
        eq(marblesChanges.scope, scope),
        gt(marblesChanges.position, head.compacted),
        lte(marblesChanges.position, window),
        gte(marblesChanges.recordedAt, bound.before)
      )
    );
  const youngest = young?.position ?? null;
  const through = youngest === null ? window : youngest - 1;
  if (through <= head.compacted) {
    return { done: true, removed: 0 };
  }
  const removedOrigins = await removedOriginsIn(
    transaction,
    scope,
    head.compacted,
    through
  );
  const removed = await transaction
    .delete(marblesChanges)
    .where(
      and(
        eq(marblesChanges.scope, scope),
        gt(marblesChanges.position, head.compacted),
        lte(marblesChanges.position, through)
      )
    );
  await transaction
    .insert(marblesChangeLogs)
    .values({
      compacted: through,
      position: head.position,
      scope,
    })
    .onConflictDoUpdate({
      set: { compacted: through },
      target: marblesChangeLogs.scope,
    });
  await prunePropagations(
    transaction,
    scope,
    head.compacted,
    through,
    removedOrigins
  );
  return {
    done: through < window || window === floor,
    removed: (removed as { readonly rowsAffected: number }).rowsAffected,
  };
}

async function advanceLogPosition(
  transaction: CommitTransaction,
  scope: string,
  count: number
): Promise<number> {
  const [counter] = await transaction
    .insert(marblesChangeLogs)
    .values({ position: count, scope })
    .onConflictDoUpdate({
      set: {
        position: sql`${marblesChangeLogs.position} + ${count}`,
      },
      target: marblesChangeLogs.scope,
    })
    .returning({ position: marblesChangeLogs.position });
  return counter?.position ?? count;
}

async function propagateInTransaction(
  transaction: ChangeTransaction,
  scope: string,
  input: PropagateInput
): Promise<PropagateOutcome> {
  const source = await counterOf(transaction, input.fromWorkspace.id);
  if (input.fromPosition <= source.compacted) {
    throw unretainedFactError(input.fromWorkspace.id, input.fromPosition);
  }
  const target = await counterOf(transaction, scope);
  const bound = input.recordedAt - target.retention;
  if (
    !(await hasLiveInnerListenerIn(transaction, scope, input.source, bound))
  ) {
    return { kind: "no-listener" };
  }
  const fact = structuredClone(input.fact);
  const nextPosition = sql<number>`coalesce((select ${marblesChangeLogs.position} from ${marblesChangeLogs} where ${marblesChangeLogs.scope} = ${scope}), 0) + 1`;
  const [claimed] = await transaction
    .insert(marblesPropagations)
    .values({
      originPosition: input.origin.position,
      originScope: input.origin.workspace.id,
      position: nextPosition,
      scope,
    })
    .onConflictDoNothing()
    .returning({ position: marblesPropagations.position });
  if (claimed !== undefined) {
    await transaction.insert(marblesChanges).values({
      id: fact.id,
      originPosition: input.origin.position,
      originRoot: input.origin.workspace.root,
      originScope: input.origin.workspace.id,
      payload: fact,
      position: claimed.position,
      recordedAt: input.recordedAt,
      runId: input.runId,
      scope,
      source: input.source,
      type: fact.type,
    });
    await advanceLogPosition(transaction, scope, 1);
    await compactChanges(transaction, scope, {
      before: bound,
      limit: APPEND_PRUNE_LIMIT,
      now: input.recordedAt,
      registered: [],
      seenSince: bound,
    });
    return {
      deduplicated: false,
      kind: "propagated",
      position: claimed.position,
    };
  }
  const [existing] = await transaction
    .select({ position: marblesPropagations.position })
    .from(marblesPropagations)
    .where(
      and(
        eq(marblesPropagations.scope, scope),
        eq(marblesPropagations.originScope, input.origin.workspace.id),
        eq(marblesPropagations.originPosition, input.origin.position)
      )
    );
  if (existing === undefined) {
    throw new Error(
      `propagated fact ${input.origin.workspace.id}:${String(input.origin.position)} conflicted without a propagation record`
    );
  }
  return {
    deduplicated: true,
    kind: "propagated",
    position: existing.position,
  };
}

export class ChangeRecorder {
  readonly scope: string;
  readonly #causingRun: (() => string | undefined) | undefined;
  readonly #causes = new Map<string, string>();
  readonly #listeners = new EmitListeners();
  #waking = false;

  constructor(
    scope: string,
    options: { causingRun?: () => string | undefined } = {}
  ) {
    this.#causingRun = options.causingRun;
    this.scope = scope;
  }

  cause(): string | null {
    return this.#causingRun?.() ?? null;
  }

  causing<S extends object>(store: S): S {
    return this.#noting(store, () => this.#causingRun?.() ?? null);
  }

  async record(
    transaction: CommitTransaction,
    source: string,
    events: readonly Fact[] | undefined,
    cause: string | null = null
  ): Promise<void> {
    if (events === undefined || events.length === 0) {
      return;
    }
    const last = await advanceLogPosition(
      transaction,
      this.scope,
      events.length
    );
    const recordedAt = Date.now();
    const rows = events.map((fact, index) => ({
      id: fact.id,
      payload: fact,
      position: last - events.length + index + 1,
      recordedAt,
      runId: this.#causes.get(fact.id) ?? cause,
      scope: this.scope,
      source,
      type: fact.type,
    }));
    for (const batch of batches(rows)) {
      await transaction.insert(marblesChanges).values(batch);
    }
    this.#wake();
  }

  watch(listener: () => void): () => void {
    return this.#listeners.add(listener);
  }

  #noting<S extends object>(store: S, runOf: () => string | null): S {
    return new Proxy(store, {
      get: (target, property) => {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") {
          return value;
        }
        if (property === "commit") {
          return (write: object) =>
            this.#caused(write, runOf(), (taken) =>
              Reflect.apply(value, target, [taken])
            );
        }
        if (property === "transaction") {
          return (work: (view: object) => Promise<unknown>) => {
            const runId = runOf();
            return Reflect.apply(value, target, [
              (view: object) => work(this.#noting(view, () => runId)),
            ]);
          };
        }
        return value.bind(target);
      },
    });
  }

  async #caused(
    write: object,
    runId: string | null,
    commit: (taken: object) => unknown
  ): Promise<void> {
    const events = ownedEvents<Fact>(Reflect.get(write, "events"));
    const noted: string[] = [];
    if (runId !== null) {
      for (const { id } of events ?? []) {
        if (!this.#causes.has(id)) {
          this.#causes.set(id, runId);
          noted.push(id);
        }
      }
    }
    try {
      await commit(withEvents(write, events));
    } finally {
      for (const id of noted) {
        this.#causes.delete(id);
      }
    }
  }

  #wake(): void {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Biome narrows the field to its initial value; a wake under way sets it.
    if (this.#waking) {
      return;
    }
    this.#waking = true;
    setTimeout(() => {
      this.#waking = false;
      this.#listeners.emit();
    }, 0);
  }
}

function withEvents(
  write: object,
  events: readonly Fact[] | undefined
): object {
  const own = Reflect.getOwnPropertyDescriptor(write, "events");
  if (own !== undefined && !own.configurable && own.writable === false) {
    return write;
  }
  return new Proxy(write, {
    get: (target, property, receiver) =>
      property === "events" ? events : Reflect.get(target, property, receiver),
  });
}

export class DatabaseChangeLog implements ChangeLog {
  readonly #database: StoreDatabase;
  readonly #scope: string;
  readonly #owner: string;

  constructor(database: StoreDatabase, scope: string, owner = "") {
    this.#database = database;
    this.#scope = scope;
    this.#owner = owner;
  }

  compact(bound: CompactionBound): Promise<CompactionStep> {
    return this.#database.transaction((transaction) =>
      compactChanges(transaction, this.#scope, bound)
    );
  }

  declare(
    key: ObserverKey,
    now: number,
    from: ObserveOrigin = "local"
  ): Promise<ObserverState> {
    return this.#database.transaction(async (transaction) => {
      const head = await counterOf(transaction, this.#scope);
      await transaction
        .insert(marblesObservers)
        .values({
          ...this.#key(key),
          from,
          position: head.position,
          seenAt: now,
        })
        .onConflictDoUpdate({
          set: { from, seenAt: now },
          target: [
            marblesObservers.scope,
            marblesObservers.source,
            marblesObservers.name,
          ],
        });
      const [row] = await transaction
        .select()
        .from(marblesObservers)
        .where(this.#where(key));
      if (row === undefined) {
        throw new Error(`observer ${key.name} was not filed`);
      }
      return stateOf(row);
    });
  }

  async fail(key: ObserverKey, failure: ObserverFailure): Promise<boolean> {
    const written = await this.#database
      .update(marblesObservers)
      .set({
        failures: sql`${marblesObservers.failures} + 1`,
        lastError: failure.error,
        retryAt: failure.retryAt,
        seenAt: failure.now,
        stuckSince: failure.stuckSince,
      })
      .where(and(this.#where(key), this.#holds()))
      .returning({ name: marblesObservers.name });
    return written.length > 0;
  }

  async unstick(key: ObserverKey): Promise<boolean> {
    const written = await this.#database
      .update(marblesObservers)
      .set({ stuckSince: null })
      .where(and(this.#where(key), this.#holds()))
      .returning({ name: marblesObservers.name });
    return written.length > 0;
  }

  async head(): Promise<number> {
    return (await counterOf(this.#database, this.#scope)).position;
  }

  async move(key: ObserverKey, move: ObserverMove): Promise<MoveOutcome> {
    const compacted = sql<number>`coalesce((select ${marblesChangeLogs.compacted} from ${marblesChangeLogs} where ${marblesChangeLogs.scope} = ${this.#scope}), 0)`;
    const last = move.handed ? move.to - 1 : move.to;
    const through = sql<number>`min(${compacted}, ${last})`;
    const passesGap = sql`${through} > ${move.from}`;
    const [moved] = await this.#database
      .update(marblesObservers)
      .set({
        failures: 0,
        lastError: null,
        missedFrom: sql`case when ${passesGap} then ${move.from + 1} else ${marblesObservers.missedFrom} end`,
        missedThrough: sql`case when ${passesGap} then ${through} else ${marblesObservers.missedThrough} end`,
        position: move.to,
        retryAt: null,
        seenAt: move.now,
      })
      .where(
        and(
          this.#where(key),
          eq(marblesObservers.position, move.from),
          this.#holds()
        )
      )
      .returning({
        gap: sql<number>`${passesGap}`,
        missedFrom: marblesObservers.missedFrom,
        missedThrough: marblesObservers.missedThrough,
      });
    if (moved === undefined) {
      return (await this.#holding(this.#database))
        ? { kind: "elsewhere" }
        : { kind: "unclaimed" };
    }
    return {
      kind: "moved",
      missed:
        moved.gap && moved.missedFrom !== null && moved.missedThrough !== null
          ? { from: moved.missedFrom, through: moved.missedThrough }
          : null,
    };
  }

  observers(): Promise<readonly ObserverState[]> {
    return readObservers(this.#database, this.#scope);
  }

  async read(query: ChangeQuery): Promise<readonly LoggedChange[]> {
    const rows = await changesAfter(this.#database, this.#scope, query);
    return rows.map((row) => ({
      fact: row.payload as Fact,
      ...(row.originScope !== null && row.originPosition !== null
        ? {
            origin: {
              position: row.originPosition,
              workspace: workspaceOf(row.originScope, row.originRoot),
            },
          }
        : {}),
      position: row.position,
      runId: row.runId,
      source: row.source,
    }));
  }

  propagate(input: PropagateInput): Promise<PropagateOutcome> {
    return this.#database.transaction((transaction) =>
      propagateInTransaction(transaction, this.#scope, input)
    );
  }

  async setRetention(retention: number): Promise<void> {
    await this.#database
      .insert(marblesChangeLogs)
      .values({ retention, scope: this.#scope })
      .onConflictDoUpdate({
        set: { retention },
        target: marblesChangeLogs.scope,
      });
  }

  #holds() {
    return sql`exists (select 1 from ${marblesDeliveryClaims} where ${marblesDeliveryClaims.scope} = ${this.#scope} and ${marblesDeliveryClaims.ownerId} = ${this.#owner})`;
  }

  async #holding(database: Pick<StoreDatabase, "select">): Promise<boolean> {
    const [row] = await database
      .select({ ownerId: marblesDeliveryClaims.ownerId })
      .from(marblesDeliveryClaims)
      .where(eq(marblesDeliveryClaims.scope, this.#scope));
    return row?.ownerId === this.#owner;
  }

  #key(key: ObserverKey) {
    return { name: key.name, scope: this.#scope, source: key.source };
  }

  #where(key: ObserverKey) {
    return observerWhere(this.#scope, key);
  }
}

function originCondition(scope: string, from: ObserveOrigin = "local") {
  switch (from) {
    case "inner":
      return and(
        isNotNull(marblesChanges.originScope),
        ne(marblesChanges.originScope, scope)
      );
    case "all":
      return or(
        isNull(marblesChanges.originScope),
        ne(marblesChanges.originScope, scope)
      );
    default:
      return isNull(marblesChanges.originScope);
  }
}

export function changesAfter(
  database: Pick<StoreDatabase, "select">,
  scope: string,
  query: ChangeQuery
) {
  return database
    .select({
      originPosition: marblesChanges.originPosition,
      originRoot: marblesChanges.originRoot,
      originScope: marblesChanges.originScope,
      payload: marblesChanges.payload,
      position: marblesChanges.position,
      runId: marblesChanges.runId,
      source: marblesChanges.source,
    })
    .from(marblesChanges)
    .where(
      and(
        eq(marblesChanges.scope, scope),
        eq(marblesChanges.source, query.source),
        gt(marblesChanges.position, query.after),
        originCondition(scope, query.from),
        query.types === undefined
          ? undefined
          : inList(marblesChanges.type, query.types)
      )
    )
    .orderBy(asc(marblesChanges.position))
    .limit(query.limit ?? CHANGE_BATCH);
}

export async function counterOf(
  database: Pick<StoreDatabase, "select">,
  scope: string
): Promise<{
  readonly compacted: number;
  readonly position: number;
  readonly retention: number;
}> {
  const [row] = await database
    .select({
      compacted: marblesChangeLogs.compacted,
      position: marblesChangeLogs.position,
      retention: marblesChangeLogs.retention,
    })
    .from(marblesChangeLogs)
    .where(eq(marblesChangeLogs.scope, scope));
  return row === undefined
    ? { compacted: 0, position: 0, retention: CHANGE_RETENTION_MS }
    : {
        compacted: row.compacted,
        position: row.position,
        retention: row.retention ?? CHANGE_RETENTION_MS,
      };
}

export async function readObservers(
  database: Pick<StoreDatabase, "select">,
  scope: string
): Promise<readonly ObserverState[]> {
  const rows = await database
    .select()
    .from(marblesObservers)
    .where(eq(marblesObservers.scope, scope))
    .orderBy(asc(marblesObservers.source), asc(marblesObservers.name));
  return rows.map(stateOf);
}

function stateOf(row: typeof marblesObservers.$inferSelect): ObserverState {
  return {
    failures: row.failures,
    lastError: row.lastError,
    missed:
      row.missedFrom === null || row.missedThrough === null
        ? null
        : { from: row.missedFrom, through: row.missedThrough },
    name: row.name,
    position: row.position,
    retryAt: row.retryAt,
    source: row.source,
    stuckSince: row.stuckSince,
  };
}
