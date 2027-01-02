import { Events } from "@foundry/events";
import { SqliteEventStore } from "@foundry/events/store/sqlite";
import { emitResourceChange } from "~/database/resource-changes";
import type { StoreDatabase } from "~/database/types";

export class ChangeRecorder {
  readonly scope: string;
  readonly #bindings = new WeakMap<StoreDatabase, Events>();
  constructor(scope: string) {
    this.scope = scope;
  }
  bind(database: StoreDatabase): Events {
    let events = this.#bindings.get(database);
    if (!events) {
      events = new Events({
        store: new SqliteEventStore({
          database,
          onChange: emitResourceChange,
          scope: this.scope,
        }),
      });
      this.#bindings.set(database, events);
    }
    return events;
  }
}
export {
  DatabaseDeliveryStore,
  type DatabaseDeliveryStoreOptions,
  readObserverStatus,
  registerDatabaseWakeKey,
  wakeScope,
  watchScope,
} from "@foundry/events/store/sqlite";
