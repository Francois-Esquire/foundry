export function ownedEvents<E>(events: unknown): readonly E[] | undefined {
  if (events === undefined) {
    return;
  }
  if (!Array.isArray(events)) {
    throw new TypeError("events must be an array");
  }
  return plainJson("events", events) as E[];
}

export interface PlainJsonOptions {
  readonly forbidAccessors?: boolean;
  readonly forbidProto?: boolean;
  readonly omitUndefined?: boolean;
}

export function plainJson(
  at: string,
  value: unknown,
  options?: PlainJsonOptions
): unknown {
  return copied(at, value, new Set(), {
    forbidAccessors: options?.forbidAccessors === true,
    forbidProto: options?.forbidProto === true,
    omitUndefined: options?.omitUndefined === true,
  });
}

interface ResolvedPlainJsonOptions {
  readonly forbidAccessors: boolean;
  readonly forbidProto: boolean;
  readonly omitUndefined: boolean;
}

function copied(
  at: string,
  value: unknown,
  ancestors: Set<object>,
  options: ResolvedPlainJsonOptions
): unknown {
  switch (typeof value) {
    case "boolean":
    case "string":
      return value;
    case "number":
      if (!Number.isFinite(value) || Object.is(value, -0)) {
        throw new TypeError(`${at} must be a finite number other than -0`);
      }
      return value;
    case "object":
      break;
    default:
      throw new TypeError(`${at} has no JSON form (${typeof value})`);
  }
  if (value === null) {
    return null;
  }
  if (ancestors.has(value)) {
    throw new TypeError(`${at} contains itself`);
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return plainArray(at, value, ancestors, options);
    }
    return plainObject(at, value, ancestors, options);
  } finally {
    ancestors.delete(value);
  }
}

function plainObject(
  at: string,
  value: object,
  ancestors: Set<object>,
  options: ResolvedPlainJsonOptions
): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new TypeError(
      `${at} must be a plain object whose own properties are all enumerable`
    );
  }
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (options.forbidProto && key === "__proto__") {
      throw new TypeError(`${at} must not define own "__proto__" property`);
    }
    let entry: unknown;
    if (options.forbidAccessors) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (
        descriptor === undefined ||
        descriptor.get !== undefined ||
        descriptor.set !== undefined
      ) {
        throw new TypeError(`${at}.${key} must be a plain data property`);
      }
      entry = descriptor.value;
    } else {
      entry = Reflect.get(value, key);
    }
    if (options.omitUndefined && entry === undefined) {
      continue;
    }
    Object.defineProperty(copy, key, {
      configurable: true,
      enumerable: true,
      value: copied(`${at}.${key}`, entry, ancestors, options),
      writable: true,
    });
  }
  return copy;
}

export function isPlainObject(value: unknown): value is object {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Object.getOwnPropertyNames(value).length === Object.keys(value).length &&
    Object.getOwnPropertySymbols(value).length === 0
  );
}

function plainArray(
  at: string,
  value: readonly unknown[],
  ancestors: Set<object>,
  options: ResolvedPlainJsonOptions
): unknown[] {
  if (
    Object.getPrototypeOf(value) !== Array.prototype ||
    Object.getOwnPropertySymbols(value).length > 0
  ) {
    throw new TypeError(`${at} must be a plain array holding only its entries`);
  }
  const copy = Array.from({ length: value.length }, (_, index) => {
    let item: unknown;
    if (options.forbidAccessors) {
      const descriptor = Object.getOwnPropertyDescriptor(value, index);
      if (descriptor === undefined) {
        throw new TypeError(`${at}[${index}] is a hole in an array`);
      }
      if (descriptor.get !== undefined || descriptor.set !== undefined) {
        throw new TypeError(`${at}[${index}] must be a plain data property`);
      }
      item = descriptor.value;
    } else {
      if (!Object.hasOwn(value, index)) {
        throw new TypeError(`${at}[${index}] is a hole in an array`);
      }
      item = value[index];
    }
    return copied(`${at}[${index}]`, item, ancestors, options);
  });
  if (Object.getOwnPropertyNames(value).length !== copy.length + 1) {
    throw new TypeError(`${at} must be a plain array holding only its entries`);
  }
  return copy;
}

export function ownedWrite<W extends { readonly events?: readonly unknown[] }>(
  write: W
): W {
  const { events, ...rest } = write;
  const taken = ownedEvents(events);
  const copy = structuredClone(rest);
  return (taken === undefined ? copy : { ...copy, events: taken }) as W;
}
