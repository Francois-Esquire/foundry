import { plainJson } from "@foundry/lib/plain-json";
import { EventError } from "./errors";

export const DEFAULT_MAX_EVENT_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

declare const payloadType: unique symbol;

export type EventRecordData = Readonly<Record<string, unknown>>;

export interface EventRecord<
  TData extends EventRecordData = EventRecordData,
  TType extends string = string,
> {
  readonly data: TData;
  readonly id: string;
  readonly scope: string;
  readonly timestamp: string;
  readonly type: TType;
}

export interface RawEvent {
  readonly at: string;
  readonly id: string;
  readonly type: string;
}

export type DomainEvent<TEvent extends RawEvent> = TEvent extends {
  readonly type: infer TType extends string;
}
  ? EventRecord<Omit<TEvent, "at" | "id" | "type">, TType>
  : never;

export function assertEventScope(scope: string): void {
  if (scope.length === 0 || !scope.isWellFormed() || scope.includes("\u0000")) {
    throw new RangeError(
      "scope must be a nonempty string with no U+0000 and no lone surrogate"
    );
  }
}

export function toEventRecord<TEvent extends RawEvent>(
  raw: TEvent,
  scope: string,
  maxBytes = DEFAULT_MAX_EVENT_BYTES
): DomainEvent<TEvent> {
  assertEventScope(scope);
  const fact = plainJson("event", raw, {
    forbidAccessors: true,
    forbidProto: true,
  }) as TEvent;
  const { at, id, type, ...data } = fact;
  if (!(type.trim() && id.trim() && Number.isFinite(Date.parse(at)))) {
    throw new EventError("validation", "Invalid event identity, type or time");
  }
  if (encoder.encode(JSON.stringify(fact)).length > maxBytes) {
    throw new EventError("validation", "Event exceeds maxBytes");
  }
  return {
    data,
    id,
    scope,
    timestamp: at,
    type,
  } as DomainEvent<TEvent>;
}

export type DeliveredEvent<T extends EventRecord = EventRecord> = T & {
  propagate(): Promise<void>;
  readonly signal: AbortSignal;
};

export type Source<T extends EventRecord = EventRecord> = symbol & {
  readonly [payloadType]?: T;
};

export type Handler<T> = (
  event: T extends EventRecord ? DeliveredEvent<T> : T
) => void | Promise<void>;

export const SOURCE: unique symbol = Symbol.for("marbles.source") as never;

export interface Observable<T extends EventRecord> {
  readonly [SOURCE]: Source<T>;
}

const SOURCE_PREFIX = "marbles.source.";
const keys = new Map<symbol, string>();

export function defineSource<T extends EventRecord>(key: string): Source<T> {
  const source = Symbol.for(`${SOURCE_PREFIX}${key}`);
  keys.set(source, key);
  return source as Source<T>;
}

export function sourceKey(source: symbol): string | undefined {
  const known = keys.get(source);
  if (known !== undefined) {
    return known;
  }
  const shared = Symbol.keyFor(source);
  if (shared?.startsWith(SOURCE_PREFIX)) {
    return shared.slice(SOURCE_PREFIX.length);
  }
  return undefined;
}

export function observable<O extends object, T extends EventRecord>(
  target: O,
  source: Source<T>
): O & Observable<T> {
  Object.defineProperty(target, SOURCE, { value: source });
  return target as O & Observable<T>;
}
