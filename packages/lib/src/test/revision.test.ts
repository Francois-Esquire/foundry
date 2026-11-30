import {
  assertExpectedRevision,
  assertRevision,
  checkExpectedRevisions,
  INITIAL_REVISION,
  isRevision,
  nextRevision,
} from "@foundry/lib/revision";
import { expect, it } from "vitest";

const NOT_REVISIONS: readonly unknown[] = [
  -1,
  -0,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.MAX_SAFE_INTEGER + 1,
  "1",
  null,
];

function conflict(info: {
  actual: number | null;
  expected: number | null;
  id?: string;
}): Error {
  return new Error(
    `${info.id ?? "row"}: expected ${String(info.expected)} got ${String(info.actual)}`
  );
}

it("advances rows through revisions and refuses writes that expect another", () => {
  const stored = new Map<string, number>();
  const write = (id: string, expected?: number | null): string | number => {
    try {
      assertExpectedRevision(stored.get(id), expected, conflict);
    } catch (error) {
      return (error as Error).message;
    }
    const next = nextRevision(stored.get(id));
    stored.set(id, next);
    return next;
  };

  expect(write("a", null), "create expecting absent").toBe(INITIAL_REVISION);
  expect(write("a"), "unconditional update").toBe(2);
  expect(write("a", 2), "conditional update").toBe(3);
  expect(write("a", 2), "stale update").toBe("row: expected 2 got 3");
  expect(write("b", 1), "update of absent").toBe("row: expected 1 got null");
  expect(write("a", null), "create over present").toBe(
    "row: expected null got 3"
  );
  expect(write("a", -1), "invalid expectation").toBe(
    "expectedRevision must be a non-negative safe integer"
  );
  expect(
    [nextRevision(), nextRevision(null), nextRevision(0)],
    "first"
  ).toEqual([1, 1, 1]);

  stored.set("b", 4);
  expect(
    () =>
      checkExpectedRevisions(
        { a: 3, b: 4, c: null, d: undefined } as unknown as Record<
          string,
          number | null
        >,
        (id) => stored.get(id),
        conflict
      ),
    "batch by map agrees"
  ).not.toThrow();
  expect(
    () =>
      checkExpectedRevisions({ a: 3, b: 3 }, (id) => stored.get(id), conflict),
    "batch by map"
  ).toThrow("b: expected 3 got 4");
  expect(
    () =>
      checkExpectedRevisions(
        [
          { id: "a", revision: 3 },
          { id: "c", revision: 0 },
        ],
        (id) => stored.get(id),
        conflict
      ),
    "batch by entries"
  ).toThrow("c: expected 0 got null");
  expect(
    () =>
      checkExpectedRevisions(
        [
          { id: "a", revision: 3 },
          { id: "c", revision: null },
        ],
        (id) => stored.get(id),
        conflict
      ),
    "batch by entries agrees"
  ).not.toThrow();
  expect(
    () => checkExpectedRevisions(undefined, () => 1, conflict),
    "no expectations"
  ).not.toThrow();

  expect([isRevision(0), isRevision(1)], "revisions").toEqual([true, true]);
  expect(NOT_REVISIONS.filter(isRevision), "not revisions").toEqual([]);
  for (const value of NOT_REVISIONS) {
    expect(() => assertRevision(value, "rev"), String(value)).toThrow(
      new RangeError("rev must be a non-negative safe integer")
    );
  }
});
