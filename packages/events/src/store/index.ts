import type {
  DeliveryStore,
  ObserverStatus,
  PersistedObserver,
} from "./delivery";

type Operation = Exclude<
  keyof DeliveryStore,
  "observers" | "status" | "failed"
>;
export type EventWrite = {
  [K in Operation]: { kind: K; args: Parameters<DeliveryStore[K]> };
}[Operation];
export type CommitResult<W extends EventWrite> = Awaited<
  ReturnType<DeliveryStore[W["kind"]]>
>;

export interface EventBatch {
  readonly events: readonly import("../source").EventRecord[];
  readonly scope: string;
  readonly source: string;
}
export interface EventStore {
  commit<W extends EventWrite>(write: W): Promise<CommitResult<W>>;
  readonly database?: object;
  listObservers(): Promise<readonly PersistedObserver[]>;
  readonly scope: string;
  stage?(batch: EventBatch): {
    persist?(transaction: object): Promise<void>;
    commit(): void;
  };
  status(): Promise<ObserverStatus>;
}

export class ScopedStore implements EventStore {
  readonly #store: DeliveryStore;
  readonly scope: string;
  constructor(store: DeliveryStore, scope: string) {
    this.#store = store;
    this.scope = scope;
  }
  commit<W extends EventWrite>(write: W): Promise<CommitResult<W>> {
    const method = this.#store[write.kind] as (
      ...args: W["args"]
    ) => Promise<CommitResult<W>>;
    return method.call(this.#store, ...write.args);
  }
  status() {
    return this.#store.status();
  }
  listObservers() {
    return this.#store.observers();
  }
}
