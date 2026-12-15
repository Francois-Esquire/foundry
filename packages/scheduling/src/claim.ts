import { instanceGone, sameInstance } from "@foundry/lib/instance-identity";
import { canonicalizeJson } from "@foundry/lib/json";
import type { ProcessIdentity } from "@foundry/lib/process-identity";
import { Effect } from "effect";
import type {
  Instant,
  Lease,
  Occurrence,
  OccurrenceId,
  ScheduleError,
  SchedulerOwner,
  StoreError,
} from "./domain";
import type { ScheduleStoreService } from "./store/index";

export type ClaimResult = "claimed" | "decided" | "held-by-peer";

interface InFlightToken {
  readonly owner: SchedulerOwner;
}

export interface ClaimCache {
  readonly claimed: Map<OccurrenceId, Occurrence>;
  readonly inFlight: Map<OccurrenceId, InFlightToken>;
}

const inFlightByStore = new WeakMap<
  ScheduleStoreService,
  Map<OccurrenceId, Set<InFlightToken>>
>();

const storeClaims = (store: ScheduleStoreService) => {
  let byId = inFlightByStore.get(store);
  if (byId === undefined) {
    byId = new Map();
    inFlightByStore.set(store, byId);
  }
  return byId;
};

const reserveInFlight = (
  store: ScheduleStoreService,
  id: OccurrenceId,
  owner: SchedulerOwner
): InFlightToken => {
  const token: InFlightToken = { owner };
  const byId = storeClaims(store);
  let active = byId.get(id);
  if (active === undefined) {
    active = new Set();
    byId.set(id, active);
  }
  active.add(token);
  return token;
};

const releaseInFlight = (
  store: ScheduleStoreService,
  id: OccurrenceId,
  token: InFlightToken
) => {
  const byId = inFlightByStore.get(store);
  const active = byId?.get(id);
  if (active === undefined) {
    return;
  }
  active.delete(token);
  if (active.size === 0) {
    byId?.delete(id);
  }
};

const isOwnerInFlight = (
  store: ScheduleStoreService,
  id: OccurrenceId,
  owner: SchedulerOwner
) => {
  const active = inFlightByStore.get(store)?.get(id);
  if (active === undefined) {
    return false;
  }
  for (const token of active) {
    if (sameInstance(token.owner, owner)) {
      return true;
    }
  }
  return false;
};

export interface ClaimerOptions {
  readonly claimTtlMs: number | undefined;
  readonly isOwnerGone: (owner: ProcessIdentity) => boolean;
  readonly self: SchedulerOwner;
  readonly store: ScheduleStoreService;
}

type AcquireOutcome = "claimed" | "conflict" | "in-flight";

export const makeClaimer = ({
  claimTtlMs,
  isOwnerGone,
  self,
  store,
}: ClaimerOptions) => {
  const validClaimTtlMs =
    claimTtlMs !== undefined && Number.isFinite(claimTtlMs) && claimTtlMs > 0
      ? claimTtlMs
      : undefined;

  const claimExpired = (lease: Lease, now: Instant) =>
    lease.expiresAt === undefined
      ? validClaimTtlMs !== undefined &&
        lease.claimedAt + validClaimTtlMs <= now
      : lease.expiresAt <= now;

  const claimStale = (lease: Lease, now: Instant) =>
    Effect.sync(
      () =>
        claimExpired(lease, now) ||
        (!sameInstance(lease.owner, self) &&
          instanceGone(lease.owner, self, isOwnerGone))
    );

  const trackClaim = (
    occurrence: Occurrence,
    cache: ClaimCache | undefined,
    token: InFlightToken
  ): boolean => {
    if (cache === undefined) {
      return false;
    }
    cache.claimed.set(occurrence.id, occurrence);
    if (cache.inFlight.has(occurrence.id)) {
      return false;
    }
    cache.inFlight.set(occurrence.id, token);
    return true;
  };

  const untrackClaim = (id: OccurrenceId, cache: ClaimCache | undefined) => {
    cache?.claimed.delete(id);
    const token = cache?.inFlight.get(id);
    if (token !== undefined) {
      cache?.inFlight.delete(id);
      releaseInFlight(store, id, token);
    }
  };

  const tryAcquire = (
    occurrence: Occurrence,
    cache: ClaimCache | undefined,
    attempt: () => Effect.Effect<boolean, StoreError>,
    blockedByOwner?: SchedulerOwner
  ): Effect.Effect<AcquireOutcome, StoreError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        if (
          isOwnerInFlight(store, occurrence.id, self) ||
          (blockedByOwner !== undefined &&
            isOwnerInFlight(store, occurrence.id, blockedByOwner))
        ) {
          return Effect.succeed<AcquireOutcome>("in-flight");
        }
        const token = reserveInFlight(store, occurrence.id, self);
        let kept = false;
        return restore(attempt()).pipe(
          Effect.map((won): AcquireOutcome => {
            if (won) {
              kept = trackClaim(occurrence, cache, token);
              return "claimed";
            }
            return "conflict";
          }),
          Effect.onExit(() =>
            kept
              ? Effect.void
              : Effect.sync(() => releaseInFlight(store, occurrence.id, token))
          )
        );
      })
    );

  const takeOver = (
    occurrence: Occurrence,
    existing: Occurrence,
    exclusive: boolean,
    cache: ClaimCache | undefined,
    blockedByOwner?: SchedulerOwner
  ): Effect.Effect<ClaimResult, ScheduleError> =>
    Effect.map(
      tryAcquire(
        occurrence,
        cache,
        () => store.claim(occurrence, existing, exclusive),
        blockedByOwner
      ),
      (outcome): ClaimResult =>
        outcome === "claimed" ? "claimed" : "held-by-peer"
    );

  const claimOwnExisting = (
    occurrence: Occurrence,
    existing: Occurrence,
    lease: Lease,
    exclusive: boolean,
    now: Instant,
    cache: ClaimCache | undefined
  ): Effect.Effect<ClaimResult, ScheduleError> => {
    const owned = cache?.claimed.get(occurrence.id);
    if (
      owned !== undefined &&
      canonicalizeJson(existing) === canonicalizeJson(owned)
    ) {
      return Effect.succeed("claimed");
    }
    if (
      isOwnerInFlight(store, occurrence.id, lease.owner) ||
      isOwnerInFlight(store, occurrence.id, self) ||
      (lease.owner.instanceId !== undefined && !claimExpired(lease, now))
    ) {
      return Effect.succeed("held-by-peer");
    }
    return takeOver(occurrence, existing, exclusive, cache, lease.owner);
  };

  const claimExisting = (
    occurrence: Occurrence,
    existing: Occurrence,
    exclusive: boolean,
    now: Instant,
    cache: ClaimCache | undefined
  ): Effect.Effect<ClaimResult, ScheduleError> => {
    if (existing.state.kind !== "claimed") {
      return Effect.succeed("decided");
    }
    const { lease } = existing.state;
    if (sameInstance(lease.owner, self)) {
      return claimOwnExisting(
        occurrence,
        existing,
        lease,
        exclusive,
        now,
        cache
      );
    }
    if (isOwnerInFlight(store, occurrence.id, lease.owner)) {
      return Effect.succeed("held-by-peer");
    }
    return Effect.flatMap(claimStale(lease, now), (stale) =>
      stale
        ? takeOver(occurrence, existing, exclusive, cache, lease.owner)
        : Effect.succeed<ClaimResult>("held-by-peer")
    );
  };

  const claimAroundPeer = (
    occurrence: Occurrence,
    now: Instant,
    cache: ClaimCache | undefined
  ): Effect.Effect<ClaimResult, ScheduleError> =>
    Effect.gen(function* () {
      const claimed = yield* store.listOccurrences({
        scheduleId: occurrence.scheduleId,
        state: "claimed",
      });
      for (const other of claimed) {
        if (other.id === occurrence.id || other.state.kind !== "claimed") {
          continue;
        }
        const { owner } = other.state.lease;
        if (
          isOwnerInFlight(store, other.id, owner) ||
          !(yield* claimStale(other.state.lease, now))
        ) {
          return "held-by-peer";
        }
        yield* store.releaseClaim(other.id, owner, other);
      }
      const outcome = yield* tryAcquire(occurrence, cache, () =>
        store.claim(occurrence, undefined, true)
      );
      return outcome === "claimed" ? "claimed" : "held-by-peer";
    });

  const claim = (
    occurrence: Occurrence,
    exclusive: boolean,
    now: Instant,
    cache?: ClaimCache
  ): Effect.Effect<ClaimResult, ScheduleError> =>
    Effect.gen(function* () {
      if (!cache?.claimed.has(occurrence.id)) {
        const outcome = yield* tryAcquire(occurrence, cache, () =>
          store.claim(occurrence, undefined, exclusive)
        );
        if (outcome === "claimed") {
          return "claimed";
        }
        if (outcome === "in-flight") {
          return "held-by-peer";
        }
      }
      const existing = yield* store.getOccurrence(occurrence.id);
      if (existing !== undefined) {
        return yield* claimExisting(
          occurrence,
          existing,
          exclusive,
          now,
          cache
        );
      }
      return exclusive
        ? yield* claimAroundPeer(occurrence, now, cache)
        : "held-by-peer";
    });

  const claimedOccurrence = (
    base: Omit<Occurrence, "state">,
    now: Instant
  ): Occurrence => ({
    ...base,
    state: {
      claimedAt: now,
      kind: "claimed",
      lease: {
        claimedAt: now,
        ...(validClaimTtlMs === undefined
          ? {}
          : { expiresAt: now + validClaimTtlMs }),
        owner: self,
      },
    },
  });

  const clearInFlight = (cache: ClaimCache) =>
    Effect.sync(() => {
      for (const [id, token] of cache.inFlight) {
        releaseInFlight(store, id, token);
      }
      cache.inFlight.clear();
      cache.claimed.clear();
    });

  return {
    claim,
    claimedOccurrence,
    claimStale,
    clearInFlight,
    isInFlight: (id: OccurrenceId, owner: SchedulerOwner) =>
      isOwnerInFlight(store, id, owner),
    untrackClaim,
  };
};
