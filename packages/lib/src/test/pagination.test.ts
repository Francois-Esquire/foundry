import {
  buildPage,
  collectPages,
  DEFAULT_PAGE_LIMIT,
  emptyPage,
  MAX_PAGE_LIMIT,
  pageAfter,
  pageFromRows,
  pageLimit,
  sliceRanked,
} from "@foundry/lib/pagination";
import { expect, it } from "vitest";

const LETTERS = ["a", "b", "c", "d", "e"];
const NUMBERS = [1, 2, 3, 4, 5];

it("pages a listing every way a store pages one, then collects it whole", async () => {
  expect(
    pageAfter(LETTERS, { limit: 2 }, (v) => v),
    "first page"
  ).toEqual({
    items: ["a", "b"],
    nextCursor: "b",
    total: 5,
  });
  expect(
    pageAfter(LETTERS, { cursor: "d", limit: 2 }, (v) => v),
    "last page"
  ).toEqual({ items: ["e"], total: 5 });
  expect(
    pageAfter(LETTERS, { cursor: "e" }, (v) => v),
    "past the end"
  ).toEqual({
    items: [],
    total: 5,
  });
  expect(
    () => pageAfter(LETTERS, { cursor: "zz" }, (v) => v),
    "unknown cursor"
  ).toThrow(new RangeError("Page cursor is invalid"));

  expect(sliceRanked(NUMBERS, 2, 2), "ranked middle").toEqual({
    items: [3, 4],
    nextCursor: 4,
    total: 5,
  });
  expect(sliceRanked(NUMBERS, 2, 10), "ranked past").toEqual({
    items: [],
    total: 5,
  });
  expect(emptyPage(), "empty").toEqual({ items: [], total: 0 });

  const hydrated: number[] = [];
  expect(
    buildPage([1, 2, 3], 2, 4, 12, (value) => {
      hydrated.push(value);
      return { value };
    }),
    "built from limit + 1 rows"
  ).toEqual({ items: [{ value: 1 }, { value: 2 }], nextCursor: 6, total: 12 });
  expect(hydrated, "hydrated only the page").toEqual([1, 2]);
  expect(
    buildPage([1], 2, 0, undefined, (v) => v),
    "built, no total"
  ).toEqual({
    items: [1],
  });
  expect(
    pageFromRows([{ id: "b" }, { id: "c" }], 1, 3, (row) => ({ id: row.id })),
    "keyset page"
  ).toEqual({ items: [{ id: "b" }], nextCursor: { id: "b" }, total: 3 });
  expect(
    pageFromRows([], 1, undefined, () => 0),
    "keyset, nothing"
  ).toEqual({
    items: [],
  });

  const cursors: (number | undefined)[] = [];
  const read = (cursor: number | undefined) => {
    cursors.push(cursor);
    return Promise.resolve(sliceRanked(NUMBERS, 2, cursor ?? 0));
  };
  expect(await collectPages(read), "collected").toEqual(NUMBERS);
  expect(cursors, "every continuation once").toEqual([undefined, 2, 4]);
  expect(
    await collectPages(read, { maxItems: 5, maxPages: 3 }),
    "within bounds"
  ).toEqual(NUMBERS);

  expect(
    [pageLimit(undefined), pageLimit(500), pageLimit(7)],
    "default limits"
  ).toEqual([DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT, 7]);
  expect(
    [pageLimit(undefined, { fallback: 10 }), pageLimit(500, { max: 100 })],
    "custom limits"
  ).toEqual([10, 100]);
});

it("refuses page limits and collection bounds that are not positive safe integers, and stops when told", async () => {
  const read = (cursor: number | undefined) =>
    Promise.resolve(sliceRanked(NUMBERS, 2, cursor ?? 0));
  for (const value of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    expect(() => pageLimit(value), `limit ${value}`).toThrow(
      new RangeError("Page limit must be a positive safe integer")
    );
  }
  const refusals = [
    [{ maxPages: 2 }, "collectPages exceeded maxPages limit (2)"],
    [{ maxItems: 4 }, "collectPages exceeded maxItems limit (4)"],
    [{ maxItems: 0 }, "maxItems must be a positive safe integer"],
    [{ maxPages: 1.5 }, "maxPages must be a positive safe integer"],
  ] as const;
  for (const [options, message] of refusals) {
    await expect(collectPages(read, options), message).rejects.toThrow(
      new RangeError(message)
    );
  }

  const before = new AbortController();
  const stop = new Error("stop paging");
  await expect(
    collectPages(
      (cursor: number | undefined) => {
        if (cursor === 2) {
          before.abort(stop);
        }
        return read(cursor);
      },
      { signal: before.signal }
    ),
    "aborted before a read"
  ).rejects.toBe(stop);
  const during = new AbortController();
  const last = new Error("stop at the last page");
  await expect(
    collectPages(
      async (cursor: number | undefined) => {
        const page = await read(cursor);
        if (page.nextCursor === undefined) {
          during.abort(last);
        }
        return page;
      },
      { signal: during.signal }
    ),
    "aborted during the last read"
  ).rejects.toBe(last);
});
