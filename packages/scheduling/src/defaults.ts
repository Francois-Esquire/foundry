import type { Instant } from "./domain";

export const DEFAULT_CLAIM_TTL_MS = 60_000;
export const DEFAULT_MAX_OCCURRENCES = 100;
export const DEFAULT_SETTLE_POLL_MS = 5000;

export const earliest = (one: Instant | undefined, other: Instant | null) =>
  other === null ? one : Math.min(one ?? other, other);
