import type { TaskStore } from "@foundry/tasks";
import { SqliteTaskStore } from "@foundry/tasks/store/sqlite";
import { aroundCalls, busyError } from "~/database/busy";
import {
  ChangeRecorder,
  DatabaseDeliveryStore,
  wakeScope,
  watchScope,
} from "~/database/changes";

import type { StoreDatabase } from "~/database/types";
import type { WorkspaceRecords } from "~/lib/events/records";
import { RecordsGate } from "~/lib/events/records-gate";
import { type RawEvent, toMarblesEvent } from "~/lib/events/source";
import type { DeliveryStore } from "~/lib/events/store";
import { DEFAULT_LEASE_TTL_MS } from "~/lib/events/store";

export class TaskStorageError extends Error {
  override readonly name = "TaskStorageError";
}

export interface DatabaseWorkspaceRecordsOptions {
  readonly changes?: ChangeRecorder;
  readonly database: StoreDatabase;
  readonly scope: string;
}

export class DatabaseWorkspaceRecords implements WorkspaceRecords {
  readonly taskStore: TaskStore;
  readonly deliveries: DeliveryStore;
  readonly changes: ChangeRecorder;
  readonly #database: StoreDatabase;
  readonly #scope: string;
  readonly #rawDeliveries: DatabaseDeliveryStore;
  readonly #gate = new RecordsGate();

  constructor(options: DatabaseWorkspaceRecordsOptions) {
    const { database, scope } = options;
    this.#database = database;
    this.#scope = scope;
    const changes = options.changes ?? new ChangeRecorder(scope);
    if (changes.scope !== scope) {
      throw new Error(
        `the change recorder of workspace ${changes.scope} cannot record workspace ${scope}'s tasks`
      );
    }
    this.changes = changes;
    this.#rawDeliveries = new DatabaseDeliveryStore({
      database,
      onWake: (receiver) => wakeScope(database, receiver),
      scope,
    });
    this.deliveries = aroundCalls(this.#rawDeliveries, (call) =>
      this.#call(call)
    );
    const store = new SqliteTaskStore({
      database,
      events: changes.bind(database),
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
    try {
      await this.#rawDeliveries.releaseLease();
    } catch (error) {
      throw storageError(error) ?? error;
    }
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

  releaseDelivery(): Promise<void> {
    return this.deliveries.releaseLease();
  }

  async record(source: string, events: readonly RawEvent[]): Promise<void> {
    if (events.length === 0) {
      return;
    }
    const prepared = events.map((raw) => toMarblesEvent(raw, this.#scope));
    await this.deliveries.record(source, prepared, [this.#scope], Date.now());
  }

  watch(listener: () => void): () => void {
    return watchScope(this.#database, this.#scope, listener);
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
