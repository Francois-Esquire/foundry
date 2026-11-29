export type ClockNow = () => number;

export interface ClockSlot {
  current: ClockNow;
  readonly explicit: boolean;
}

export function createClockSlot(now?: ClockNow): ClockSlot {
  return {
    current: now ?? Date.now,
    explicit: now !== undefined,
  };
}

export function isoTimestamp(now: ClockNow = Date.now): string {
  return new Date(now()).toISOString();
}
