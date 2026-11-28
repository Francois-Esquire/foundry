import { describe, expect, it } from "vitest";

import {
  applyNullablePatch,
  cloneMetadataPatch,
  mergeMetadata,
} from "../patch";

describe("patch", () => {
  it("merges metadata where undefined preserves and null deletes top-level keys", () => {
    const base = { a: 1, b: "two", nested: { keep: true, nil: null } };
    const merged = mergeMetadata(base, {
      a: undefined,
      b: null,
      c: [1, null, "x"],
    });

    expect(merged).toStrictEqual({
      a: 1,
      c: [1, null, "x"],
      nested: { keep: true, nil: null },
    });
    expect("b" in merged).toBe(false);
    expect(merged.nested).not.toBe(base.nested);
  });

  it("handles undefined base and undefined patch cleanly", () => {
    expect(mergeMetadata(undefined, undefined)).toStrictEqual({});
    expect(
      mergeMetadata(undefined, { a: 1, b: null, c: undefined })
    ).toStrictEqual({ a: 1 });
    expect(mergeMetadata({ a: 1 }, undefined)).toStrictEqual({ a: 1 });
  });

  it("rejects __proto__, getters, non-plain objects, cycles, and non-JSON values", () => {
    const protoPatch = JSON.parse('{"__proto__":{"polluted":true}}') as Record<
      string,
      never
    >;
    expect(() => mergeMetadata({}, protoPatch)).toThrow(TypeError);

    const nestedProto = JSON.parse(
      '{"nested":{"__proto__":{"polluted":true}}}'
    ) as Record<string, never>;
    expect(() => mergeMetadata({}, nestedProto)).toThrow(TypeError);

    const withGetter = {};
    Object.defineProperty(withGetter, "x", {
      enumerable: true,
      get: () => 1,
    });
    expect(() => mergeMetadata({}, withGetter)).toThrow(TypeError);

    const nestedGetter = {};
    Object.defineProperty(nestedGetter, "y", {
      enumerable: true,
      get: () => 2,
    });
    expect(() => mergeMetadata({}, { nested: nestedGetter as never })).toThrow(
      TypeError
    );

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => mergeMetadata({}, { cyclic: cyclic as never })).toThrow(
      TypeError
    );

    expect(() => mergeMetadata({}, new Date() as never)).toThrow(TypeError);
    expect(() => mergeMetadata({}, { bad: Number.NaN })).toThrow(TypeError);
    expect(() => mergeMetadata({}, { bad: -0 })).toThrow(TypeError);
  });

  it("clones metadata patches preserving null deletions and omitting undefined", () => {
    const nested = { keep: true };
    const cloned = cloneMetadataPatch({
      drop: null,
      keep: undefined,
      nested,
    });
    expect(cloned).toStrictEqual({ drop: null, nested: { keep: true } });
    expect("keep" in cloned).toBe(false);
    expect(cloned.nested).not.toBe(nested);
    expect(() => cloneMetadataPatch({ bad: Number.NaN })).toThrow(TypeError);
  });

  it("applies nullable scalar patches", () => {
    expect(applyNullablePatch("hello", undefined)).toBe("hello");
    expect(applyNullablePatch("hello", null)).toBeNull();
    expect(applyNullablePatch("hello", "world")).toBe("world");
    expect(applyNullablePatch<string | null>(null, undefined)).toBeNull();
    expect(applyNullablePatch<string | null>(null, "set")).toBe("set");
  });
});
