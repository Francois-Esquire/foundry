import type { JsonValue } from "./json";
import { isPlainObject, plainJson } from "./plain-json";

export type MetadataValue =
  | null
  | boolean
  | number
  | string
  | readonly MetadataValue[]
  | { readonly [key: string]: MetadataValue | undefined };

export type MetadataInput = Readonly<Record<string, MetadataValue | undefined>>;

export type MetadataRecord = Readonly<Record<string, JsonValue>>;

export type MetadataPatch = Readonly<Record<string, MetadataValue | undefined>>;

export interface MergeMetadataOptions {
  readonly label?: string;
}

function defineField<T>(
  target: Record<string, T>,
  key: string,
  value: T
): void {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}

function readOwnDataProperty(at: string, target: object, key: string): unknown {
  if (key === "__proto__") {
    throw new TypeError(`${at} must not define own "__proto__" property`);
  }
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (
    descriptor === undefined ||
    descriptor.get !== undefined ||
    descriptor.set !== undefined
  ) {
    throw new TypeError(`${at}.${key} must be a plain data property`);
  }
  return descriptor.value;
}

const STRICT_JSON_OPTIONS = {
  forbidAccessors: true,
  forbidProto: true,
  omitUndefined: true,
} as const;

export function cloneMetadataPatch<T extends object = MetadataPatch>(
  patch: T,
  options?: MergeMetadataOptions
): T {
  const label = options?.label ?? "metadata";
  if (!isPlainObject(patch)) {
    throw new TypeError(
      `${label} must be a plain object whose own properties are all enumerable`
    );
  }
  const copy: Record<string, JsonValue | null> = {};
  for (const key of Object.keys(patch)) {
    const value = readOwnDataProperty(label, patch, key);
    if (value === undefined) {
      continue;
    }
    if (value === null) {
      defineField(copy, key, null);
      continue;
    }
    defineField(
      copy,
      key,
      plainJson(`${label}.${key}`, value, STRICT_JSON_OPTIONS) as JsonValue
    );
  }
  return copy as T;
}

export function mergeMetadata<T extends object = Record<string, JsonValue>>(
  base: T | MetadataInput | undefined,
  patch:
    | Readonly<Record<string, unknown>>
    | { readonly [K in keyof T]?: unknown }
    | undefined,
  options?: MergeMetadataOptions
): T {
  const label = options?.label ?? "metadata";
  let result: Record<string, JsonValue> = {};

  if (base !== undefined) {
    if (!isPlainObject(base)) {
      throw new TypeError(
        `${label} must be a plain object whose own properties are all enumerable`
      );
    }
    result = plainJson(label, base, STRICT_JSON_OPTIONS) as Record<
      string,
      JsonValue
    >;
  }

  if (patch === undefined) {
    return result as T;
  }

  const cloned = cloneMetadataPatch(patch, { label }) as Record<
    string,
    JsonValue | null
  >;
  for (const [key, value] of Object.entries(cloned)) {
    if (value === null) {
      delete result[key];
      continue;
    }
    defineField(result, key, value);
  }

  return result as T;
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
