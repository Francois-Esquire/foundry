import type {
  FactOrigin,
  ObserveOrigin,
  PropagateInput,
} from "~/lib/events/orbit";
import type { Fact } from "~/lib/events/source";

export interface PropagatedRecord {
  readonly deduplicated: boolean;
  readonly position: number;
}

export interface ChangeLog {
  compact(bound: CompactionBound): Promise<CompactionStep>;
  declare(
    key: ObserverKey,
    now: number,
    from?: ObserveOrigin
  ): Promise<ObserverState>;
  fail(key: ObserverKey, failure: ObserverFailure): Promise<boolean>;
  hasInnerListener?(source: string): Promise<boolean>;
  head(): Promise<number>;
  move(key: ObserverKey, move: ObserverMove): Promise<MoveOutcome>;
  observers(): Promise<readonly ObserverState[]>;
  read(query: ChangeQuery): Promise<readonly LoggedChange[]>;
  recordPropagated(input: PropagateInput): Promise<PropagatedRecord>;
  unstick(key: ObserverKey): Promise<boolean>;
}

export type MoveOutcome =
  | { readonly kind: "moved"; readonly missed: MissedRange | null }
  | { readonly kind: "elsewhere" }
  | { readonly kind: "unclaimed" };

export interface MissedRange {
  readonly from: number;
  readonly through: number;
}

export interface ObserverKey {
  readonly name: string;
  readonly source: string;
}

export interface ObserverState extends ObserverKey {
  readonly failures: number;
  readonly lastError: string | null;
  readonly missed: MissedRange | null;
  readonly position: number;
  readonly retryAt: number | null;
  readonly stuckSince: number | null;
}

export interface ObserverFailure {
  readonly error: string;
  readonly now: number;
  readonly retryAt: number;
  readonly stuckSince: number | null;
}

export interface ObserverMove {
  readonly from: number;
  readonly handed: boolean;
  readonly now: number;
  readonly to: number;
}

export interface CompactionStep {
  readonly done: boolean;
  readonly removed: number;
}

export const CHANGE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export const COMPACTION_STEP = 5000;

export interface CompactionBound {
  readonly before: number;
  readonly limit?: number;
  readonly now: number;
  readonly registered: readonly ObserverKey[];
  readonly seenSince: number;
}

export interface ChangeQuery {
  readonly after: number;
  readonly from?: ObserveOrigin;
  readonly limit?: number;
  readonly source: string;
  readonly types?: readonly string[];
}

export const CHANGE_BATCH = 100;

export interface LoggedChange {
  readonly fact: Fact;
  readonly origin?: FactOrigin;
  readonly position: number;
  readonly runId: string | null;
  readonly source: string;
}

export interface RecordedFact {
  readonly fact: Fact;
  readonly recordedAt: number;
  readonly runId: string | null;
  readonly source: string;
}

interface MemoryChange extends RecordedFact {
  readonly origin?: FactOrigin;
  readonly position: number;
}

interface MemoryObserver {
  failures: number;
  from: ObserveOrigin;
  lastError: string | null;
  missed: { readonly from: number; readonly through: number } | null;
  position: number;
  retryAt: number | null;
  seenAt: number;
  stuckSince: number | null;
}

const KEY = (key: ObserverKey) => `${key.source}\0${key.name}`;

const ORIGIN_KEY = (origin: FactOrigin) =>
  `${origin.workspace.id}\0${String(origin.position)}`;

export class MemoryChangeLog implements ChangeLog {
  readonly #changes: MemoryChange[] = [];
  readonly #observers = new Map<
    string,
    MemoryObserver & { readonly key: ObserverKey }
  >();
  readonly #propagated = new Map<string, number>();
  readonly #scope: string | undefined;
  #position = 0;
  #compacted = 0;

  constructor(scope?: string) {
    this.#scope = scope;
  }

  record(facts: readonly RecordedFact[]): void {
    for (const fact of facts) {
      this.#position += 1;
      const cloned = structuredClone(fact);
      this.#changes.push({
        ...cloned,
        position: this.#position,
      });
    }
  }

  recordPropagated(input: PropagateInput): Promise<PropagatedRecord> {
    const key = ORIGIN_KEY(input.origin);
    const existing = this.#propagated.get(key);
    if (existing !== undefined) {
      return Promise.resolve({ deduplicated: true, position: existing });
    }
    this.#position += 1;
    const position = this.#position;
    this.#changes.push({
      fact: structuredClone(input.fact),
      origin: structuredClone(input.origin),
      position,
      recordedAt: input.recordedAt,
      runId: input.runId,
      source: input.source,
    });
    this.#propagated.set(key, position);
    const bound = input.recordedAt - CHANGE_RETENTION_MS;
    this.#compactChanges({
      before: bound,
      now: input.recordedAt,
      registered: [],
      seenSince: bound,
    });
    return Promise.resolve({ deduplicated: false, position });
  }

  compact(bound: CompactionBound): Promise<CompactionStep> {
    return Promise.resolve(this.#compactChanges(bound));
  }

  #compactChanges(bound: CompactionBound): CompactionStep {
    for (const key of bound.registered) {
      const observer = this.#observers.get(KEY(key));
      if (observer !== undefined) {
        observer.seenAt = bound.now;
      }
    }
    const floor = Math.min(
      this.#position,
      ...[...this.#observers.values()]
        .filter((observer) => observer.seenAt >= bound.seenSince)
        .map((observer) => observer.position)
    );
    const window = Math.min(
      floor,
      this.#compacted + (bound.limit ?? COMPACTION_STEP)
    );
    const young = this.#changes.find(
      (change) =>
        change.position > this.#compacted &&
        change.position <= window &&
        change.recordedAt >= bound.before
    );
    const through = young === undefined ? window : young.position - 1;
    if (through <= this.#compacted) {
      return { done: true, removed: 0 };
    }
    const first = this.#changes.findIndex(
      (change) => change.position > through
    );
    const removed = first === -1 ? this.#changes.length : first;
    this.#changes.splice(0, removed);
    this.#compacted = through;
    return {
      done: through < window || window === floor,
      removed,
    };
  }

  declare(
    key: ObserverKey,
    now: number,
    from: ObserveOrigin = "local"
  ): Promise<ObserverState> {
    let observer = this.#observers.get(KEY(key));
    if (observer === undefined) {
      observer = {
        failures: 0,
        from,
        key,
        lastError: null,
        missed: null,
        position: this.#position,
        retryAt: null,
        seenAt: now,
        stuckSince: null,
      };
      this.#observers.set(KEY(key), observer);
    } else {
      observer.from = from;
    }
    observer.seenAt = now;
    return Promise.resolve(stateOf(observer.key, observer));
  }

  hasInnerListener(source: string): Promise<boolean> {
    return Promise.resolve(
      [...this.#observers.values()].some(
        (observer) =>
          observer.key.source === source &&
          (observer.from === "inner" || observer.from === "all")
      )
    );
  }

  fail(key: ObserverKey, failure: ObserverFailure): Promise<boolean> {
    const observer = this.#observers.get(KEY(key));
    if (observer !== undefined) {
      observer.failures += 1;
      observer.lastError = failure.error;
      observer.retryAt = failure.retryAt;
      observer.seenAt = failure.now;
      observer.stuckSince = failure.stuckSince;
    }
    return Promise.resolve(true);
  }

  head(): Promise<number> {
    return Promise.resolve(this.#position);
  }

  move(key: ObserverKey, move: ObserverMove): Promise<MoveOutcome> {
    const observer = this.#observers.get(KEY(key));
    if (observer === undefined || observer.position !== move.from) {
      return Promise.resolve({ kind: "elsewhere" });
    }
    const missed = missedBy(move, this.#compacted);
    observer.position = move.to;
    observer.failures = 0;
    observer.lastError = null;
    observer.retryAt = null;
    observer.seenAt = move.now;
    if (missed !== null) {
      observer.missed = missed;
    }
    return Promise.resolve({ kind: "moved", missed });
  }

  observers(): Promise<readonly ObserverState[]> {
    return Promise.resolve(
      [...this.#observers.values()]
        .map((observer) => stateOf(observer.key, observer))
        .sort(byKey)
    );
  }

  unstick(key: ObserverKey): Promise<boolean> {
    const observer = this.#observers.get(KEY(key));
    if (observer !== undefined) {
      observer.stuckSince = null;
    }
    return Promise.resolve(true);
  }

  read(query: ChangeQuery): Promise<readonly LoggedChange[]> {
    const from = query.from ?? "local";
    return Promise.resolve(
      this.#changes
        .filter(
          (change) =>
            change.position > query.after &&
            change.source === query.source &&
            (query.types === undefined ||
              query.types.includes(change.fact.type)) &&
            matchesOrigin(change.origin, from, this.#scope)
        )
        .slice(0, query.limit ?? CHANGE_BATCH)
        .map((change) => ({
          fact: structuredClone(change.fact),
          ...(change.origin === undefined
            ? {}
            : { origin: structuredClone(change.origin) }),
          position: change.position,
          runId: change.runId,
          source: change.source,
        }))
    );
  }
}

function matchesOrigin(
  origin: FactOrigin | undefined,
  from: ObserveOrigin,
  scope: string | undefined
): boolean {
  switch (from) {
    case "inner":
      return (
        origin !== undefined &&
        (scope === undefined || origin.workspace.id !== scope)
      );
    case "all":
      return (
        origin === undefined ||
        scope === undefined ||
        origin.workspace.id !== scope
      );
    default:
      return origin === undefined;
  }
}

function missedBy(move: ObserverMove, compacted: number): MissedRange | null {
  const through = Math.min(compacted, move.handed ? move.to - 1 : move.to);
  return through > move.from ? { from: move.from + 1, through } : null;
}

function stateOf(key: ObserverKey, observer: MemoryObserver): ObserverState {
  return {
    failures: observer.failures,
    lastError: observer.lastError,
    missed: observer.missed,
    name: key.name,
    position: observer.position,
    retryAt: observer.retryAt,
    source: key.source,
    stuckSince: observer.stuckSince,
  };
}

function byKey(left: ObserverKey, right: ObserverKey): number {
  return (
    left.source.localeCompare(right.source) ||
    left.name.localeCompare(right.name)
  );
}
