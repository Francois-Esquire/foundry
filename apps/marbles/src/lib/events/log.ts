import type {
  FactOrigin,
  ObserveOrigin,
  PropagateInput,
} from "~/lib/events/orbit";
import type { Fact } from "~/lib/events/source";

export type PropagateOutcome =
  | {
      readonly deduplicated: boolean;
      readonly kind: "propagated";
      readonly position: number;
    }
  | { readonly kind: "no-listener" };

export interface ChangeLog {
  compact(bound: CompactionBound): Promise<CompactionStep>;
  declare(
    key: ObserverKey,
    now: number,
    from?: ObserveOrigin
  ): Promise<ObserverState>;
  fail(key: ObserverKey, failure: ObserverFailure): Promise<boolean>;
  head(): Promise<number>;
  move(key: ObserverKey, move: ObserverMove): Promise<MoveOutcome>;
  observers(): Promise<readonly ObserverState[]>;
  propagate(input: PropagateInput): Promise<PropagateOutcome>;
  read(query: ChangeQuery): Promise<readonly LoggedChange[]>;
  setRetention(retention: number): Promise<void>;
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

export const APPEND_PRUNE_LIMIT = 64;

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
  readonly generation?: string;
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

export interface RetainedPropagation {
  readonly originPosition: number;
  readonly originScope: string;
  readonly position: number;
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

interface OriginRef {
  readonly generation: string | undefined;
  readonly position: number;
  readonly scope: string;
}

interface MemoryLogPeer {
  attachNetwork(network: MemoryOrbitNetwork, scope: string): void;
  readonly compacted: number;
  detachNetwork(network: MemoryOrbitNetwork): void;
  readonly generation: string;
  prunePropagatedOrigin(
    origin: OriginRef,
    isRetainedElsewhere: (originKey: string) => boolean
  ): void;
  prunePropagatedRange(
    scope: string,
    generation: string,
    after: number,
    through: number,
    isRetainedElsewhere: (originKey: string) => boolean
  ): void;
  retainedOriginRefs(): readonly OriginRef[];
  retainedPropagations(): readonly RetainedPropagation[];
  retainsOrigin(originKey: string): boolean;
  readonly scope: string | undefined;
}

const KEY = (key: ObserverKey) => `${key.source}\0${key.name}`;

const ORIGIN_GROUP = (scope: string, generation: string | undefined) =>
  `${scope}\0${generation ?? ""}`;

const ORIGIN_KEY = (
  scope: string,
  generation: string | undefined,
  position: number
) => `${scope}\0${generation ?? ""}\0${String(position)}`;

const ORIGIN_KEY_OF = (origin: FactOrigin) =>
  ORIGIN_KEY(origin.workspace.id, origin.generation, origin.position);

const PEERS = new WeakMap<MemoryChangeLog, MemoryLogPeer>();
const WRAPPED_LOGS = new WeakMap<ChangeLog, MemoryChangeLog>();

export function unretainedFactError(
  workspaceId: string,
  position: number
): Error {
  return new Error(
    `cannot propagate change ${String(position)} from workspace ${workspaceId}: fact is no longer retained`
  );
}

export function linkMemoryChangeLog(
  wrapper: ChangeLog,
  target: MemoryChangeLog
): void {
  WRAPPED_LOGS.set(wrapper, target);
}

function unwrapMemoryChangeLog(log: ChangeLog): MemoryChangeLog | undefined {
  if (log instanceof MemoryChangeLog) {
    return log;
  }
  return WRAPPED_LOGS.get(log);
}

export function retainedPropagations(
  log: ChangeLog
): readonly RetainedPropagation[] {
  const memoryLog = unwrapMemoryChangeLog(log);
  return memoryLog === undefined
    ? []
    : (PEERS.get(memoryLog)?.retainedPropagations() ?? []);
}

export class MemoryOrbitNetwork {
  readonly #byScope = new Map<string, MemoryLogPeer>();
  readonly #peers = new Set<MemoryLogPeer>();

  attach(scope: string, log: ChangeLog): void {
    const memoryLog = unwrapMemoryChangeLog(log);
    if (memoryLog === undefined) {
      return;
    }
    const peer = PEERS.get(memoryLog);
    if (peer === undefined) {
      return;
    }
    const previous = this.#byScope.get(scope);
    if (previous !== undefined && previous !== peer) {
      this.#detachPeer(scope, previous);
    }
    this.#byScope.set(scope, peer);
    this.#peers.add(peer);
    peer.attachNetwork(this, scope);
  }

  detach(scope: string, log: ChangeLog): void {
    const memoryLog = unwrapMemoryChangeLog(log);
    if (memoryLog === undefined) {
      return;
    }
    const peer = PEERS.get(memoryLog);
    if (peer === undefined) {
      return;
    }
    this.#detachPeer(scope, peer);
  }

  ensureSourceRetained(
    fromScope: string,
    fromPosition: number,
    fromGeneration: string | undefined
  ): void {
    const source = this.#byScope.get(fromScope);
    if (fromGeneration !== undefined) {
      if (
        source === undefined ||
        source.generation !== fromGeneration ||
        fromPosition <= source.compacted
      ) {
        throw unretainedFactError(fromScope, fromPosition);
      }
      return;
    }
    if (source !== undefined && fromPosition <= source.compacted) {
      throw unretainedFactError(fromScope, fromPosition);
    }
  }

  onCompacted(
    peer: MemoryLogPeer,
    after: number,
    through: number,
    removedOrigins: readonly OriginRef[]
  ): void {
    const { scope } = peer;
    if (scope !== undefined) {
      for (const target of this.#peers) {
        target.prunePropagatedRange(
          scope,
          peer.generation,
          after,
          through,
          (originKey) => this.#retainedElsewhere(target, originKey)
        );
      }
    }
    for (const origin of removedOrigins) {
      if (this.#originStillActive(origin)) {
        continue;
      }
      for (const target of this.#peers) {
        target.prunePropagatedOrigin(origin, (originKey) =>
          this.#retainedElsewhere(target, originKey)
        );
      }
    }
  }

  #detachPeer(scope: string, peer: MemoryLogPeer): void {
    const releasedOrigins = peer.retainedOriginRefs();
    if (this.#byScope.get(scope) === peer) {
      this.#byScope.delete(scope);
    }
    this.#peers.delete(peer);
    peer.detachNetwork(this);
    for (const target of this.#peers) {
      target.prunePropagatedRange(
        scope,
        peer.generation,
        0,
        Number.POSITIVE_INFINITY,
        (originKey) => this.#retainedElsewhere(target, originKey)
      );
    }
    for (const origin of releasedOrigins) {
      if (this.#originStillActive(origin)) {
        continue;
      }
      for (const target of this.#peers) {
        target.prunePropagatedOrigin(origin, (originKey) =>
          this.#retainedElsewhere(target, originKey)
        );
      }
    }
  }

  #originStillActive(origin: OriginRef): boolean {
    const source = this.#byScope.get(origin.scope);
    if (source === undefined) {
      return false;
    }
    if (
      origin.generation !== undefined &&
      source.generation !== origin.generation
    ) {
      return false;
    }
    return origin.position > source.compacted;
  }

  #retainedElsewhere(target: MemoryLogPeer, originKey: string): boolean {
    for (const other of this.#peers) {
      if (other !== target && other.retainsOrigin(originKey)) {
        return true;
      }
    }
    return false;
  }
}

export class MemoryChangeLog implements ChangeLog {
  readonly #changes: MemoryChange[] = [];
  readonly #generation = crypto.randomUUID();
  readonly #observers = new Map<
    string,
    MemoryObserver & { readonly key: ObserverKey }
  >();
  readonly #propagated = new Map<
    string,
    { readonly origin: OriginRef; readonly position: number }
  >();
  readonly #propagatedByOrigin = new Map<string, Set<number>>();
  readonly #retainedOrigins = new Map<
    string,
    { count: number; readonly origin: OriginRef }
  >();
  #network: MemoryOrbitNetwork | undefined;
  #retention = CHANGE_RETENTION_MS;
  #scope: string | undefined;
  #position = 0;
  #compacted = 0;
  readonly #peer: MemoryLogPeer;

  constructor(scope?: string) {
    this.#scope = scope;
    const self = this;
    this.#peer = {
      attachNetwork(network, registeredScope) {
        self.#network = network;
        self.#scope ??= registeredScope;
      },
      get compacted() {
        return self.#compacted;
      },
      detachNetwork(network) {
        if (self.#network === network) {
          self.#network = undefined;
        }
      },
      get generation() {
        return self.#generation;
      },
      prunePropagatedOrigin(origin, isRetainedElsewhere) {
        self.#pruneOrigin(origin, isRetainedElsewhere);
      },
      prunePropagatedRange(
        originScope,
        generation,
        after,
        through,
        isRetainedElsewhere
      ) {
        self.#pruneRange(
          originScope,
          generation,
          after,
          through,
          isRetainedElsewhere
        );
        self.#pruneRange(
          originScope,
          undefined,
          after,
          through,
          isRetainedElsewhere
        );
      },
      retainedOriginRefs() {
        return [...self.#retainedOrigins.values()].map((entry) => entry.origin);
      },
      retainedPropagations() {
        return [...self.#propagated.values()].map((entry) => ({
          originPosition: entry.origin.position,
          originScope: entry.origin.scope,
          position: entry.position,
        }));
      },
      retainsOrigin(originKey) {
        return self.#retainedOrigins.has(originKey);
      },
      get scope() {
        return self.#scope;
      },
    };
    PEERS.set(this, this.#peer);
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

  setRetention(retention: number): Promise<void> {
    this.#retention = retention;
    return Promise.resolve();
  }

  propagate(input: PropagateInput): Promise<PropagateOutcome> {
    try {
      this.#ensureSourceRetained(input);
    } catch (error) {
      return Promise.reject(error);
    }
    const bound = input.recordedAt - this.#retention;
    if (!this.#hasLiveInnerListener(input.source, bound)) {
      return Promise.resolve({ kind: "no-listener" });
    }
    const key = ORIGIN_KEY_OF(input.origin);
    const existing = this.#propagated.get(key);
    if (existing !== undefined) {
      return Promise.resolve({
        deduplicated: true,
        kind: "propagated",
        position: existing.position,
      });
    }
    this.#position += 1;
    const position = this.#position;
    const origin = structuredClone(input.origin);
    this.#changes.push({
      fact: structuredClone(input.fact),
      origin,
      position,
      recordedAt: input.recordedAt,
      runId: input.runId,
      source: input.source,
    });
    const ref: OriginRef = {
      generation: origin.generation,
      position: origin.position,
      scope: origin.workspace.id,
    };
    this.#propagated.set(key, { origin: ref, position });
    const groupKey = ORIGIN_GROUP(ref.scope, ref.generation);
    let positions = this.#propagatedByOrigin.get(groupKey);
    if (positions === undefined) {
      positions = new Set<number>();
      this.#propagatedByOrigin.set(groupKey, positions);
    }
    positions.add(ref.position);
    const retained = this.#retainedOrigins.get(key);
    if (retained === undefined) {
      this.#retainedOrigins.set(key, { count: 1, origin: ref });
    } else {
      retained.count += 1;
    }
    this.#compactChanges({
      before: bound,
      limit: APPEND_PRUNE_LIMIT,
      now: input.recordedAt,
      registered: [],
      seenSince: bound,
    });
    return Promise.resolve({
      deduplicated: false,
      kind: "propagated",
      position,
    });
  }

  compact(bound: CompactionBound): Promise<CompactionStep> {
    return Promise.resolve(this.#compactChanges(bound));
  }

  #ensureSourceRetained(input: PropagateInput): void {
    if (this.#network !== undefined) {
      this.#network.ensureSourceRetained(
        input.fromWorkspace.id,
        input.fromPosition,
        input.fromGeneration
      );
      return;
    }
    if (
      this.#scope !== undefined &&
      input.fromWorkspace.id === this.#scope &&
      input.fromPosition <= this.#compacted
    ) {
      throw unretainedFactError(input.fromWorkspace.id, input.fromPosition);
    }
  }

  #hasLiveInnerListener(source: string, seenSince: number): boolean {
    for (const observer of this.#observers.values()) {
      if (
        observer.key.source === source &&
        (observer.from === "inner" || observer.from === "all") &&
        observer.seenAt >= seenSince
      ) {
        return true;
      }
    }
    return false;
  }

  #pruneRange(
    originScope: string,
    generation: string | undefined,
    after: number,
    through: number,
    isRetainedElsewhere: (originKey: string) => boolean
  ): void {
    const groupKey = ORIGIN_GROUP(originScope, generation);
    const positions = this.#propagatedByOrigin.get(groupKey);
    if (positions === undefined) {
      return;
    }
    for (const position of [...positions]) {
      if (position <= after || position > through) {
        continue;
      }
      const key = ORIGIN_KEY(originScope, generation, position);
      if (isRetainedElsewhere(key)) {
        continue;
      }
      this.#propagated.delete(key);
      positions.delete(position);
    }
    if (positions.size === 0) {
      this.#propagatedByOrigin.delete(groupKey);
    }
  }

  #pruneOrigin(
    origin: OriginRef,
    isRetainedElsewhere: (originKey: string) => boolean
  ): void {
    const key = ORIGIN_KEY(origin.scope, origin.generation, origin.position);
    if (!this.#propagated.has(key) || isRetainedElsewhere(key)) {
      return;
    }
    this.#propagated.delete(key);
    const groupKey = ORIGIN_GROUP(origin.scope, origin.generation);
    const positions = this.#propagatedByOrigin.get(groupKey);
    if (positions !== undefined) {
      positions.delete(origin.position);
      if (positions.size === 0) {
        this.#propagatedByOrigin.delete(groupKey);
      }
    }
  }

  #compactChanges(bound: CompactionBound): CompactionStep {
    for (const key of bound.registered) {
      const observer = this.#observers.get(KEY(key));
      if (observer !== undefined) {
        observer.seenAt = bound.now;
      }
    }
    const floor = this.#compactionFloor(bound.seenSince);
    const window = Math.min(
      floor,
      this.#compacted + (bound.limit ?? COMPACTION_STEP)
    );
    if (window <= this.#compacted) {
      return { done: true, removed: 0 };
    }
    const through = this.#compactionThrough(window, bound.before);
    if (through <= this.#compacted) {
      return { done: true, removed: 0 };
    }
    const { removed, removedOrigins } = this.#evictThrough(through);
    const previousCompacted = this.#compacted;
    this.#compacted = through;
    this.#network?.onCompacted(
      this.#peer,
      previousCompacted,
      through,
      removedOrigins
    );
    return {
      done: through < window || window === floor,
      removed,
    };
  }

  #compactionFloor(seenSince: number): number {
    let floor = this.#position;
    for (const observer of this.#observers.values()) {
      if (observer.seenAt >= seenSince && observer.position < floor) {
        floor = observer.position;
      }
    }
    return floor;
  }

  #compactionThrough(window: number, before: number): number {
    for (const change of this.#changes) {
      if (change.position > window) {
        break;
      }
      if (change.position > this.#compacted && change.recordedAt >= before) {
        return change.position - 1;
      }
    }
    return window;
  }

  #evictThrough(through: number): {
    readonly removed: number;
    readonly removedOrigins: readonly OriginRef[];
  } {
    let removed = 0;
    while (
      removed < this.#changes.length &&
      (this.#changes[removed]?.position ?? Number.POSITIVE_INFINITY) <= through
    ) {
      removed += 1;
    }
    const removedChanges = this.#changes.splice(0, removed);
    const removedOrigins = new Map<string, OriginRef>();
    for (const change of removedChanges) {
      if (change.origin === undefined) {
        continue;
      }
      const key = ORIGIN_KEY_OF(change.origin);
      const retained = this.#retainedOrigins.get(key);
      if (retained !== undefined) {
        retained.count -= 1;
        if (retained.count <= 0) {
          this.#retainedOrigins.delete(key);
        }
      }
      if (!removedOrigins.has(key)) {
        removedOrigins.set(key, {
          generation: change.origin.generation,
          position: change.origin.position,
          scope: change.origin.workspace.id,
        });
      }
    }
    return { removed, removedOrigins: [...removedOrigins.values()] };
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
          generation: this.#generation,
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
