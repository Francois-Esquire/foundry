import { describe, expect, it } from "vitest";

import {
  assertTimestamp,
  isTimestamp,
  systemClock,
  toDate,
  toIsoString,
  toTimestamp,
} from "../time";

describe("time", () => {
  it("validates epoch millisecond timestamps", () => {
    expect(isTimestamp(0)).toBe(true);
    expect(isTimestamp(1_700_000_000_000)).toBe(true);
    expect(isTimestamp(systemClock())).toBe(true);

    for (const invalid of [
      -1,
      -0,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      "1700000000000",
      new Date(0),
      null,
      undefined,
    ]) {
      expect(isTimestamp(invalid)).toBe(false);
      expect(() => assertTimestamp(invalid)).toThrow(RangeError);
    }
  });

  it("converts Date, number, and ISO strings to and from Timestamp", () => {
    const ms = 1_700_000_000_123;
    const iso = "2023-11-14T22:13:20.123Z";
    const date = new Date(ms);

    expect(toTimestamp(ms)).toBe(ms);
    expect(toTimestamp(date)).toBe(ms);
    expect(toTimestamp(iso)).toBe(ms);
    expect(toIsoString(ms)).toBe(iso);
    expect(toDate(ms)).toEqual(date);

    expect(() => toTimestamp(new Date("invalid"))).toThrow(RangeError);
    expect(() => toTimestamp("not-a-date")).toThrow(RangeError);
    expect(() => toTimestamp(-5)).toThrow(RangeError);
  });
});
