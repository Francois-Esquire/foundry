import type { JsonValue } from "./json";
import { isPlainObject, plainJson } from "./plain-json";

export type MetadataRecord = Readonly<Record<string, JsonValue>>;

export type MetadataPatch = Readonly<
  Record<string, JsonValue | null | undefined>
>;

export interface MergeMetadataOptions {
  readonly label?: string;
}

function assertSafePlainContainer(
  at: string,
  value: unknown,
  seen: Set<object>
): asserts value is Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new TypeError(
      `${at} must be a plain object whose own properties are all enumerable`
    );
  }
  if (seen.has(value)) {
    throw new TypeError(`${at} contains itself`);
  }
  seen.add(value);
  try {
    for (const key of Object.keys(value)) {
      if (key === "__proto__") {
        throw new TypeError(`${at} must not define own "__proto__" property`);
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (
        descriptor === undefined ||
        descriptor.get !== undefined ||
        descriptor.set !== undefined
      ) {
        throw new TypeError(`${at}.${key} must be a plain data property`);
      }
      const entry = descriptor.value;
      if (entry !== null && typeof entry === "object") {
        assertSafeNested(`${at}.${key}`, entry, seen);
      }
    }
  } finally {
    seen.delete(value);
  }
}

function assertSafeNested(at: string, value: object, seen: Set<object>): void {
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new TypeError(`${at} contains itself`);
    }
    seen.add(value);
    try {
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, index);
        if (
          descriptor !== undefined &&
          (descriptor.get !== undefined || descriptor.set !== undefined)
        ) {
          throw new TypeError(`${at}[${index}] must be a plain data property`);
        }
        const item = descriptor?.value;
        if (item !== null && typeof item === "object") {
          assertSafeNested(`${at}[${index}]`, item, seen);
        }
      }
    } finally {
      seen.delete(value);
    }
    return;
  }
  assertSafePlainContainer(at, value, seen);
}

function assertSafeTopLevelObject(
  at: string,
  value: unknown
): asserts value is Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new TypeError(
      `${at} must be a plain object whose own properties are all enumerable`
    );
  }
  for (const key of Object.keys(value)) {
    if (key === "__proto__") {
      throw new TypeError(`${at} must not define own "__proto__" property`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      descriptor.get !== undefined ||
      descriptor.set !== undefined
    ) {
      throw new TypeError(`${at}.${key} must be a plain data property`);
    }
  }
}

function defineField(
  target: Record<string, JsonValue>,
  key: string,
  value: JsonValue
): void {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}

export function mergeMetadata(
  base: MetadataRecord | undefined,
  patch: MetadataPatch | undefined,
  options?: MergeMetadataOptions
): Record<string, JsonValue> {
  const label = options?.label ?? "metadata";
  const result: Record<string, JsonValue> = {};

  if (base !== undefined) {
    assertSafePlainContainer(label, base, new Set());
    for (const [key, value] of Object.entries(base)) {
      defineField(
        result,
        key,
        plainJson(`${label}.${key}`, value) as JsonValue
      );
    }
  }

  if (patch === undefined) {
    return result;
  }

  assertSafeTopLevelObject(label, patch);
  for (const key of Object.keys(patch)) {
    const value = Reflect.get(patch, key);
    if (value === undefined) {
      continue;
    }
    if (value === null) {
      delete result[key];
      continue;
    }
    if (typeof value === "object") {
      assertSafeNested(`${label}.${key}`, value, new Set());
    }
    defineField(result, key, plainJson(`${label}.${key}`, value) as JsonValue);
  }

  return result;
}

export function applyNullablePatch<T>(
  current: T,
  patch: T | null | undefined
): T | null {
  if (patch === undefined) {
    return current;
  }
  return patch;
}
