import { sameProcess } from "@foundry/lib/process-identity";
import type { TaskId, TaskStore } from "@foundry/tasks";
import { SqliteTaskStore } from "@foundry/tasks/store/sqlite";
import { tasks as taskRows } from "@foundry/tasks/store/tables";
import { and, eq } from "drizzle-orm";
import { aroundCalls, busyError } from "~/database/busy";
import {
  ChangeRecorder,
  DatabaseDeliveryStore,
  scheduleWakeScope,
  watchScope,
} from "~/database/changes";
import { inList } from "~/database/lists";
import {
  CHANGED,
  claimJudged,
  heldBy,
  NO_OWNER,
  ownedHere,
  sameOwnerColumns,
} from "~/database/owner";
import {
  recordResourceChanges,
  withCommitEffects,
} from "~/database/resource-changes";
import { marblesDeliveryClaims } from "~/database/tables";
import type { StoreDatabase } from "~/database/types";

import type { WorkspaceRecords } from "~/lib/events/records";
import { RecordsGate } from "~/lib/events/records-gate";
import { type RawEvent, sourceKey, TASKS } from "~/lib/events/source";
import type { DeliveryStore } from "~/lib/events/store";
import type { OwnerLiveness } from "~/lib/recovery/liveness";
import { PORTABLE_OWNER_LIVENESS } from "~/lib/recovery/liveness";

const TASKS_KEY = sourceKey(TASKS) ?? "tasks";

export class TaskStorageError extends Error {
  override readonly name = "TaskStorageError";
}

export interface DatabaseWorkspaceRecordsOptions {
  readonly changes?: ChangeRecorder;
  readonly database: StoreDatabase;
  readonly liveness?: OwnerLiveness;
  readonly scope: string;
}

export class DatabaseWorkspaceRecords implements WorkspaceRecords {
  readonly taskStore: TaskStore;
  readonly deliveries: DeliveryStore;
  readonly changes: ChangeRecorder;
  readonly #database: StoreDatabase;
  readonly #scope: string;
  readonly #liveness: OwnerLiveness;
  readonly #owner = crypto.randomUUID();
  #claimed = false;
  readonly #gate = new RecordsGate();

  constructor(options: DatabaseWorkspaceRecordsOptions) {
    const { database, scope } = options;
    this.#database = database;
    this.#scope = scope;
    this.#liveness = options.liveness ?? PORTABLE_OWNER_LIVENESS;
    const changes = options.changes ?? new ChangeRecorder(scope);
    if (changes.scope !== scope) {
      throw new Error(
        `the change recorder of workspace ${changes.scope} cannot record workspace ${scope}'s tasks`
      );
    }
    this.changes = changes;
    this.deliveries = aroundCalls(
      new DatabaseDeliveryStore(database, scope, this.#owner),
      (call) => this.#call(call)
    );
    const store = new SqliteTaskStore({
      database: withCommitEffects(database),
      onCommit: async (transaction, write, targetScope) => {
        const deleted = new Set<TaskId>(write.deleteTasks ?? []);
        const touched = new Set<string>();
        for (const task of write.putTasks ?? []) {
          touched.add(task.id);
        }
        const edgeTaskIds = new Set<TaskId>();
        for (const edge of [
          ...(write.putDependencies ?? []),
          ...(write.deleteDependencies ?? []),
        ]) {
          if (!(deleted.has(edge.taskId) || touched.has(edge.taskId))) {
            edgeTaskIds.add(edge.taskId);
          }
        }
        if (edgeTaskIds.size > 0) {
          const owned = await transaction
            .select({ id: taskRows.id })
            .from(taskRows)
            .where(
              and(
                eq(taskRows.scope, targetScope),
                inList(taskRows.id, [...edgeTaskIds])
              )
            );
          for (const row of owned) {
            touched.add(row.id);
          }
        }
        await recordResourceChanges(transaction, [
          ...[...deleted].map((id) => ({
            id,
            kind: "task" as const,
            removed: true,
            workspaceId: targetScope,
          })),
          ...[...touched].map((id) => ({
            id,
            kind: "task" as const,
            removed: false,
            workspaceId: targetScope,
          })),
        ]);
        await changes.record(transaction, TASKS_KEY, write.events, targetScope);
        if (
          targetScope !== scope &&
          write.events !== undefined &&
          write.events.length > 0
        ) {
          scheduleWakeScope(database, targetScope);
        }
      },
      scope,
    });
    const committing = <T>(call: () => Promise<T>): Promise<T> =>
      this.#call(call);
    this.taskStore = {
      children: (parentId) => this.#call(() => store.children(parentId)),
      commit: (write) => committing(() => storing(store.commit(write))),
      dependenciesOf: (ids) => this.#call(() => store.dependenciesOf(ids)),
      get: (id) => this.#call(() => store.get(id)),
      list: (query) => this.#call(() => store.list(query)),
      listDependencies: (targetScope) =>
        this.#call(() => store.listDependencies(targetScope)),
      scope,
      transaction: (work) =>
        committing(() =>
          store.transaction((view) =>
            work({
              children: (parentId) => view.children(parentId),
              commit: (write) => storing(view.commit(write)),
              dependenciesOf: (ids) => view.dependenciesOf(ids),
              get: (id) => view.get(id),
              list: (query) => view.list(query),
              listDependencies: (targetScope) =>
                view.listDependencies(targetScope),
              scope,
            })
          )
        ),
    };
  }

  async close(): Promise<void> {
    await this.#gate.close();
    await this.#release();
  }

  claimDelivery(): Promise<string | undefined> {
    return this.#call(async () => {
      const holder = await this.#claim();
      if (holder === undefined) {
        this.#claimed = true;
      }
      return holder;
    });
  }

  #claim(): Promise<string | undefined> {
    const look = (database: StoreDatabase) =>
      database
        .select({
          ownerId: marblesDeliveryClaims.ownerId,
          ownerPid: marblesDeliveryClaims.ownerPid,
          ownerStarted: marblesDeliveryClaims.ownerStarted,
        })
        .from(marblesDeliveryClaims)
        .where(eq(marblesDeliveryClaims.scope, this.#scope))
        .then(([row]) => row);
    return claimJudged(
      () => look(this.#database),
      (seen) =>
        seen === undefined || seen.ownerId === this.#owner
          ? null
          : heldBy(seen, this.#liveness),
      (seen, holder) =>
        this.#database.transaction(
          async (transaction): Promise<string | undefined | typeof CHANGED> => {
            if (!sameOwnerColumns(await look(transaction), seen)) {
              return CHANGED;
            }
            if (holder !== null) {
              return sameProcess(holder, this.#liveness.identity())
                ? "another engine in this process"
                : `pid ${String(holder.pid)}`;
            }
            const owner = ownedHere(this.#owner, this.#liveness);
            await transaction
              .insert(marblesDeliveryClaims)
              .values({ ...owner, scope: this.#scope })
              .onConflictDoUpdate({
                set: owner,
                target: marblesDeliveryClaims.scope,
              });
            return undefined;
          }
        ),
      "an owner that kept changing"
    );
  }

  releaseDelivery(): Promise<void> {
    return this.#call(() => this.#release());
  }

  async #release(): Promise<void> {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Biome narrows the field to its initial value; a claim sets it.
    if (!this.#claimed) {
      return;
    }
    try {
      await this.#database
        .update(marblesDeliveryClaims)
        .set(NO_OWNER)
        .where(
          and(
            eq(marblesDeliveryClaims.scope, this.#scope),
            eq(marblesDeliveryClaims.ownerId, this.#owner)
          )
        );
    } catch (error) {
      throw busyError(error) ?? error;
    }
    this.#claimed = false;
  }

  record(source: string, events: readonly RawEvent[]): Promise<void> {
    if (events.length === 0) {
      return Promise.resolve();
    }
    return this.#call(() =>
      this.#database.transaction(async (transaction) => {
        await this.changes.record(transaction, source, events);
      })
    );
  }

  watch(listener: () => void): () => void {
    const offChanges = this.changes.watch(listener);
    const offScope = watchScope(this.#database, this.#scope, listener);
    return () => {
      offChanges();
      offScope();
    };
  }

  #call<T>(call: () => Promise<T>): Promise<T> {
    return this.#gate.run(async () => {
      try {
        return await call();
      } catch (error) {
        throw storageError(error) ?? error;
      }
    });
  }
}

async function storing(commit: Promise<void>): Promise<void> {
  try {
    await commit;
  } catch (error) {
    if (error instanceof RangeError) {
      throw new TaskStorageError(
        `this change cannot be stored in the Marbles database: ${error.message}`,
        { cause: error }
      );
    }
    throw error;
  }
}

function storageError(error: unknown): Error | undefined {
  return busyError(error);
}
