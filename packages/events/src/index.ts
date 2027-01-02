import type { JsonValue } from "@foundry/lib/json";
import {
  EVENTS,
  type EventChannel,
  type EventRecorder,
  type EventSource,
  type Fact,
  RECORD,
} from "./binding";
import { DeliveryEngine, type ObserveOptions } from "./delivery";
import { EventError } from "./errors";
import {
  DEFAULT_MAX_EVENT_BYTES,
  type DomainEvent,
  defineSource,
  type EventRecord,
  toEventRecord,
} from "./source";
import type { EventStore } from "./store/index";
import { MemoryEventStore } from "./store/memory";

export { EVENT_ERROR_CODES, EventError, type EventErrorCode } from "./errors";

type CustomEvent<M, K extends keyof M & string = keyof M & string> = {
  [P in K]: {
    type: P;
    data: M[P];
    id: string;
    scope: string;
    timestamp: string;
  };
}[K];
type Callback<T> = (event: T) => void | Promise<void>;
interface Types<K extends string> {
  readonly types?: readonly K[];
}
type Options<K extends string> = Omit<ObserveOptions, "types" | "name"> &
  Types<K> & { readonly name?: string };
type Notice<T> = T & { readonly signal: AbortSignal };
export interface Observation {
  close(): Promise<void>;
  remove(): Promise<void>;
}
export interface EventsOptions {
  readonly maxBytes?: number;
  readonly onError?: (message: string) => void;
  readonly store?: EventStore;
}
const CUSTOM = "events.custom.v1";
const managedOptions = ["concurrency", "name", "retries", "timeout"];
const deliveryOptions = new Set([...managedOptions, "types"]);
const register = Symbol("register");
const resolveChannel = Symbol("resolveChannel");

export class Events<M extends object = Record<string, JsonValue | undefined>>
  implements EventRecorder
{
  readonly #store: EventStore;
  readonly #engine: DeliveryEngine;
  readonly #maxBytes: number;
  readonly [RECORD]: EventRecorder[typeof RECORD];
  #serial = Promise.resolve();
  constructor(options: EventsOptions = {}) {
    const store: EventStore = options.store ?? new MemoryEventStore();
    this.#store = store;
    this.#maxBytes = options.maxBytes ?? DEFAULT_MAX_EVENT_BYTES;
    if (!Number.isSafeInteger(this.#maxBytes) || this.#maxBytes <= 0) {
      throw new RangeError("maxBytes must be a positive integer");
    }
    this.#engine = new DeliveryEngine({
      incremental: true,
      print: options.onError ?? ((message) => console.error(message)),
      store,
    });
    this[RECORD] = {
      scope: store.scope,
      ...(store.database ? { database: store.database } : {}),
      prepare: (source, scope, facts) => {
        const records = facts.map((fact) =>
          toEventRecord(fact, scope, this.#maxBytes)
        );
        const wake = this.#engine.stage(
          source,
          scope === store.scope ? records : []
        );
        const pending = store.stage?.({
          events: records,
          scope,
          source,
        });
        if (!pending || (store.database && !pending.persist)) {
          throw new EventError(
            "invalid_state",
            "The store cannot record in the producer transaction"
          );
        }
        return {
          ...pending,
          commit: () => {
            pending.commit();
            wake();
          },
        };
      },
    };
  }

  readonly emit = async <K extends keyof M & string>(
    type: K,
    ...args: undefined extends M[K]
      ? [data?: M[K] & JsonValue]
      : [data: M[K] & JsonValue]
  ): Promise<void> => {
    const raw = {
      at: new Date().toISOString(),
      id: crypto.randomUUID(),
      type,
      ...(args[0] === undefined ? {} : { value: args[0] }),
    };
    const event = toEventRecord(raw, this.#store.scope, this.#maxBytes);
    const wake = this.#engine.stage(CUSTOM, [event]);
    const woken = await this.#store.commit({
      args: [CUSTOM, [event], [event.scope], Date.now()],
      kind: "record",
    });
    wake(woken.includes(event.scope));
  };
  readonly subscribe = <K extends keyof M & string = keyof M & string>(
    handler: Callback<CustomEvent<M, K>>,
    options: Types<K> = {}
  ): (() => void) =>
    this[register](
      CUSTOM,
      (event) =>
        handler({ ...event, data: event.data.value } as unknown as CustomEvent<
          M,
          K
        >),
      options,
      false
    );
  readonly observe = <K extends keyof M & string = keyof M & string>(
    handler: Callback<Notice<CustomEvent<M, K>>>,
    options: Options<K> = {}
  ): Promise<Observation> =>
    this[register](
      CUSTOM,
      (event) =>
        handler({ ...event, data: event.data.value } as Notice<
          CustomEvent<M, K>
        >),
      options,
      true
    );

  #serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#serial.then(work);
    this.#serial = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
  [register](
    key: string,
    handler: Callback<Notice<EventRecord>>,
    options: Types<string>,
    managed: false
  ): () => void;
  [register](
    key: string,
    handler: Callback<Notice<EventRecord>>,
    options: Options<string>,
    managed: true
  ): Promise<Observation>;
  [register](
    key: string,
    handler: Callback<Notice<EventRecord>>,
    options: Options<string>,
    managed: boolean
  ) {
    const source = defineSource(key);
    if (
      options.types &&
      (!(Array.isArray(options.types) && options.types.length) ||
        options.types.some((t) => typeof t !== "string" || !t.trim()))
    ) {
      throw new TypeError("types must contain event names");
    }
    if (!managed) {
      if (managedOptions.some((option) => option in options)) {
        throw new EventError("validation", "Delivery options require observe");
      }
      return this.#engine.subscribe(source, handler, options.types);
    }
    const name =
      options.name ?? (this.#store.database ? "" : crypto.randomUUID());
    const declaration = {
      ...options,
      name,
      ...(options.types ? { types: [...options.types] } : {}),
    };
    return this.#serialize(async () => {
      const detach = await this.#engine.attach(source, handler, declaration);
      return {
        close: () => this.#serialize(() => detach(false)),
        remove: () => this.#serialize(() => detach(true)),
      };
    });
  }
  static [resolveChannel](channel: EventChannel, managed: boolean): Events {
    if (managed && channel.database && !channel.recorder?.[RECORD].database) {
      throw new EventError(
        "invalid_state",
        "Durable observation requires an Events binding on the SQLite store"
      );
    }
    if (!channel.recorder) {
      channel.recorder = new Events({
        store: new MemoryEventStore({ scope: channel.scope }),
      });
    }
    if (!(channel.recorder instanceof Events)) {
      throw new EventError("invalid_state", "Incompatible event recorder");
    }
    return channel.recorder;
  }
}

type Selected<T extends Fact, K extends string> = T extends Fact
  ? K extends T["type"]
    ? DomainEvent<T & { type: K }>
    : never
  : never;
function binding<T extends Fact, F extends object>(
  source: EventSource<T, F>,
  options: F,
  managed: boolean
) {
  const { channel, filter } = source[EVENTS];
  if (!filter) {
    const unsupported = Object.keys(options).find(
      (key) => !deliveryOptions.has(key)
    );
    if (unsupported) {
      throw new EventError(
        "validation",
        `Unsupported source filter: ${unsupported}`
      );
    }
  }
  const project = filter?.(options);
  const runtime = Events[resolveChannel](channel, managed);
  return { key: channel.source, project, runtime };
}

function filtered<T extends Fact>(
  project:
    | ReturnType<NonNullable<EventSource<T>[typeof EVENTS]["filter"]>>
    | undefined,
  handler: Callback<Notice<EventRecord>>
): Callback<Notice<EventRecord>> {
  if (!project) {
    return handler;
  }
  return (event) => {
    const data = project(event.data as Omit<T, "at" | "id" | "type">);
    if (data !== undefined) {
      return handler({ ...event, data });
    }
  };
}

export function subscribe<
  M extends object,
  K extends keyof M & string = keyof M & string,
>(
  source: Events<M>,
  handler: Callback<CustomEvent<M, K>>,
  options?: Types<K>
): () => void;
export function subscribe<
  T extends Fact,
  F extends object,
  K extends T["type"] = T["type"],
>(
  source: EventSource<T, F>,
  handler: Callback<Selected<T, K>>,
  options?: NoInfer<F> & Types<K>
): () => void;
export function subscribe<T extends Fact, F extends object>(
  source: EventSource<T, F> | Events,
  handler: unknown,
  options: Types<string> = {}
): () => void {
  if (typeof handler !== "function") {
    throw new TypeError("Expected an event listener");
  }
  if (source instanceof Events) {
    return source.subscribe(
      handler as Callback<CustomEvent<Record<string, JsonValue | undefined>>>,
      options
    );
  }
  const { runtime, project, key } = binding(source, options as F, false);
  return runtime[register](
    key,
    filtered<T>(project, handler as Callback<Notice<EventRecord>>),
    options,
    false
  );
}

export function observe<
  M extends object,
  K extends keyof M & string = keyof M & string,
>(
  source: Events<M>,
  handler: Callback<Notice<CustomEvent<M, K>>>,
  options?: Options<K>
): Promise<Observation>;
export function observe<
  T extends Fact,
  F extends object,
  K extends T["type"] = T["type"],
>(
  source: EventSource<T, F>,
  handler: Callback<Notice<Selected<T, K>>>,
  options?: NoInfer<F> & Options<K>
): Promise<Observation>;
export async function observe<T extends Fact, F extends object>(
  source: EventSource<T, F> | Events,
  handler: unknown,
  options: Options<string> = {}
): Promise<Observation> {
  if (typeof handler !== "function") {
    throw new TypeError("Expected an event handler");
  }
  if (source instanceof Events) {
    return await source.observe(
      handler as Callback<
        Notice<CustomEvent<Record<string, JsonValue | undefined>>>
      >,
      options
    );
  }
  const { runtime, project, key } = binding(source, options as F, true);
  return await runtime[register](
    key,
    filtered<T>(project, handler as Callback<Notice<EventRecord>>),
    options,
    true
  );
}
