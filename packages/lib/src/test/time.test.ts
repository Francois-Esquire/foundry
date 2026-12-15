import {
  assertTimestamp,
  isTimestamp,
  systemClock,
  toDate,
  toIsoString,
  toTimestamp,
} from "@foundry/lib/time";
import { expect, it } from "vitest";

const MAX_DATE_MS = 8_640_000_000_000_000;

const NOT_TIMESTAMPS: readonly unknown[] = [
  -1,
  -0,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  MAX_DATE_MS + 1,
  Number.MAX_SAFE_INTEGER,
  Number.MAX_SAFE_INTEGER + 1,
  "1700000000000",
  new Date(0),
  null,
  undefined,
];

it("reads, converts, and refuses timestamps the way a store records them", () => {
  const ms = 1_700_000_000_123;
  const iso = "2023-11-14T22:13:20.123Z";

  expect(isTimestamp(systemClock()), "system clock").toBe(true);
  expect(isTimestamp(0), "epoch").toBe(true);
  expect(isTimestamp(MAX_DATE_MS), "max JS Date ms").toBe(true);
  expect(toIsoString(MAX_DATE_MS), "max JS Date ISO").toBe(
    new Date(MAX_DATE_MS).toISOString()
  );
  expect(
    [toTimestamp(ms), toTimestamp(new Date(ms)), toTimestamp(iso)],
    "number, Date and ISO in"
  ).toEqual([ms, ms, ms]);
  expect(toIsoString(ms), "ISO out").toBe(iso);
  expect(toDate(ms), "Date out").toEqual(new Date(ms));
  expect(
    NOT_TIMESTAMPS.filter((value) => isTimestamp(value)),
    "not timestamps"
  ).toEqual([]);
  for (const value of NOT_TIMESTAMPS) {
    expect(() => assertTimestamp(value, "createdAt"), String(value)).toThrow(
      new RangeError(
        "createdAt must be a non-negative safe integer epoch millisecond"
      )
    );
  }
  for (const value of [new Date("invalid"), "not-a-date", -5]) {
    expect(() => toTimestamp(value), `refused ${String(value)}`).toThrow(
      RangeError
    );
  }
  expect(
    () => toTimestamp(true as unknown as number, "dueAt"),
    "refused boolean"
  ).toThrow(
    new TypeError("dueAt must be a Date, epoch millisecond, or string")
  );
  expect(() => toIsoString(-1), "refused ISO out").toThrow(RangeError);
});
