import { assertEventScope } from "./source";
export const EVENTS: unique symbol = Symbol.for("foundry.events");
export const RECORD: unique symbol = Symbol.for("foundry.events.record");

export interface Fact {
  readonly at: string;
  readonly id: string;
  readonly type: string;
}

export interface EventRecorder {
  readonly [RECORD]: {
    readonly database?: object;
    readonly scope: string;
    prepare(
      source: string,
      scope: string,
      facts: readonly Fact[]
    ): {
      commit(): void;
      persist?(transaction: object): Promise<void>;
    };
  };
}

export class EventChannel {
  readonly database: object | undefined;
  readonly scope: string;
  recorder: EventRecorder | undefined;
  readonly source: string;
  constructor(
    source: string,
    options: { scope?: string; database?: object; events?: EventRecorder } = {}
  ) {
    this.source = source;
    this.database = options.database;
    this.scope = options.scope ?? "default";
    assertEventScope(this.scope);
    if (options.events) {
      this.bind(options.events);
    }
  }
  bind(events: EventRecorder): void {
    if (this.recorder && this.recorder !== events) {
      throw new Error("Store already has an Events binding");
    }
    if (
      this.database !== events[RECORD].database ||
      this.scope !== events[RECORD].scope
    ) {
      throw new Error(
        "Events requires the same database and scope as its producer"
      );
    }
    this.recorder = events;
  }
  prepare(facts: readonly Fact[] | undefined, scope = this.scope) {
    if (!facts?.length) {
      return;
    }
    return this.recorder?.[RECORD].prepare(this.source, scope, facts);
  }
}

export interface EventSource<
  T extends Fact,
  F extends object = Record<never, never>,
> {
  readonly [EVENTS]: {
    readonly channel: EventChannel;
    readonly filter?: (
      options: F
    ) => (
      data: Omit<T, "at" | "id" | "type">
    ) => Omit<T, "at" | "id" | "type"> | undefined;
    readonly fact?: T;
  };
}

export function eventChannel(store: object): EventChannel {
  if (EVENTS in store && store[EVENTS] instanceof EventChannel) {
    return store[EVENTS];
  }
  throw new TypeError("This store does not support observing commits");
}

export class MemoryEvents {
  readonly #pending: (() => void)[] = [];
  readonly #identities = new Set<string>();
  readonly #channel: EventChannel;
  readonly #scopes = new Map<string, EventChannel>();
  #parent: MemoryEvents | undefined;
  forScope(scope: string): EventChannel {
    if (this.#parent) {
      return this.#parent.forScope(scope);
    }
    if (this.#channel.scope === scope) {
      return this.#channel;
    }
    const current = this.#scopes.get(scope);
    if (current) {
      return current;
    }
    const channel = new EventChannel(this.#channel.source, { scope });
    this.#scopes.set(scope, channel);
    return channel;
  }
  get channel(): EventChannel {
    return this.#parent?.channel ?? this.#channel;
  }
  inherit(parent: MemoryEvents): void {
    this.#parent = parent;
  }
  constructor(source: string, parent?: MemoryEvents) {
    this.#channel = parent?.channel ?? new EventChannel(source);
    this.#parent = parent;
  }
  draft(): MemoryEvents {
    return new MemoryEvents(this.channel.source, this);
  }
  #contains(key: string): boolean {
    if (this.#identities.has(key)) {
      return true;
    }
    return this.#parent ? this.#parent.#contains(key) : false;
  }
  stage(facts: readonly Fact[] | undefined, scope?: string): () => void {
    const channel = scope === undefined ? this.channel : this.forScope(scope);
    const pending = channel.prepare(facts);
    if (!(pending && facts)) {
      return () => undefined;
    }
    if (!this.#parent) {
      return pending.commit;
    }
    const keys = facts.map(({ id }) => JSON.stringify([channel.scope, id]));
    if (keys.some((key) => this.#contains(key))) {
      throw new Error("Duplicate event identity");
    }
    return () => {
      for (const key of keys) {
        this.#identities.add(key);
      }
      this.#pending.push(pending.commit);
    };
  }
  private get staged(): boolean {
    return this.#parent !== undefined;
  }
  apply(): void {
    const parent = this.#parent;
    if (parent?.staged) {
      parent.#pending.push(...this.#pending);
      for (const key of this.#identities) {
        parent.#identities.add(key);
      }
    } else {
      for (const flush of this.#pending) {
        flush();
      }
    }
    this.#pending.length = 0;
    this.#identities.clear();
  }
}
