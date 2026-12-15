export type Timestamp = number;

export type Clock = () => Timestamp;

export const systemClock: Clock = () => Date.now();

const MAX_TIMESTAMP = 8_640_000_000_000_000;

export function isTimestamp(value: unknown): value is Timestamp {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_TIMESTAMP &&
    !Object.is(value, -0)
  );
}

export function assertTimestamp(
  value: unknown,
  label = "timestamp"
): Timestamp {
  if (!isTimestamp(value)) {
    throw new RangeError(
      `${label} must be a non-negative safe integer epoch millisecond`
    );
  }
  return value;
}

export function toTimestamp(
  value: Date | number | string,
  label = "timestamp"
): Timestamp {
  if (typeof value === "number") {
    return assertTimestamp(value, label);
  }
  if (value instanceof Date) {
    return assertTimestamp(value.getTime(), label);
  }
  if (typeof value === "string") {
    return assertTimestamp(Date.parse(value), label);
  }
  throw new TypeError(`${label} must be a Date, epoch millisecond, or string`);
}

export function toIsoString(timestamp: Timestamp): string {
  return new Date(assertTimestamp(timestamp)).toISOString();
}

export function toDate(timestamp: Timestamp): Date {
  return new Date(assertTimestamp(timestamp));
}
