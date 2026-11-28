import { describe, expect, it } from "vitest";

import {
  assertExpectedRevision,
  assertRevision,
  checkExpectedRevisions,
  INITIAL_REVISION,
  isRevision,
  nextRevision,
} from "../revision";

describe("revision", () => {
  it("validates and advances integer revisions", () => {
    expect(INITIAL_REVISION).toBe(1);
    expect(isRevision(0)).toBe(true);
    expect(isRevision(1)).toBe(true);
    expect(nextRevision()).toBe(1);
    expect(nextRevision(null)).toBe(1);
    expect(nextRevision(0)).toBe(1);
    expect(nextRevision(4)).toBe(5);

    for (const invalid of [
      -1,
      -0,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      "1",
      null,
    ]) {
      expect(isRevision(invalid)).toBe(false);
      expect(() => assertRevision(invalid)).toThrow(RangeError);
    }
  });

  it("checks single expected revisions and delegates conflict creation", () => {
    expect(() =>
      assertExpectedRevision(2, undefined, () => new Error("unreachable"))
    ).not.toThrow();
    expect(() =>
      assertExpectedRevision(2, 2, () => new Error("unreachable"))
    ).not.toThrow();
    expect(() =>
      assertExpectedRevision(undefined, null, () => new Error("unreachable"))
    ).not.toThrow();

    expect(() =>
      assertExpectedRevision(
        3,
        2,
        ({ actual, expected }) =>
          new Error(`expected ${String(expected)} got ${String(actual)}`)
      )
    ).toThrow("expected 2 got 3");

    expect(() =>
      assertExpectedRevision(
        undefined,
        1,
        ({ actual, expected }) =>
          new Error(`expected ${String(expected)} got ${String(actual)}`)
      )
    ).toThrow("expected 1 got null");
  });

  it("checks keyed revision maps and entry arrays", () => {
    const stored = new Map<string, number>([
      ["a", 1],
      ["b", 4],
    ]);

    expect(() =>
      checkExpectedRevisions(
        { a: 1, b: 4, c: null },
        (id) => stored.get(id),
        ({ id }) => new Error(`conflict:${id}`)
      )
    ).not.toThrow();

    expect(() =>
      checkExpectedRevisions(
        { a: 1, b: 3 },
        (id) => stored.get(id),
        ({ actual, expected, id }) =>
          new Error(`${id}:${String(expected)}!=${String(actual)}`)
      )
    ).toThrow("b:3!=4");

    expect(() =>
      checkExpectedRevisions(
        [
          { id: "a", revision: 1 },
          { id: "c", revision: 0 },
        ],
        (id) => stored.get(id),
        ({ actual, expected, id }) =>
          new Error(`${id}:${String(expected)}!=${String(actual)}`)
      )
    ).toThrow("c:0!=null");
  });
});
