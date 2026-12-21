import { ambient } from "~/lib/async-context";
import { withinDurableContext } from "~/lib/durable";
import type { WorkspaceRecords } from "~/lib/events/records";
import type {
  DeliveredEvent,
  Handler,
  MarblesEvent,
  Source,
} from "~/lib/events/source";
import { sourceKey } from "~/lib/events/source";
import type {
  ClaimResult,
  DeliveryStore,
  DeliveryTarget,
  ObserverKey,
  OutcomeInput,
} from "~/lib/events/store";
import { DEFAULT_LEASE_TTL_MS } from "~/lib/events/store";
import type { ExecutionContext } from "~/lib/runs/context";
import { inContext } from "~/lib/runs/context";
import { current } from "~/lib/runs/scope";

export const DELIVERY_POLL_MS = 1000;

const FAILED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 10 * 60 * 1000;
const HANDLER_TIMEOUT_MS = 5 * 60 * 1000;
const STOP_GRACE_MS = 10 * 1000;
const LONGEST_RETRY_MS = 5 * 60 * 1000;
const FIRST_RETRY_MS = 1000;

export const retryDelay = (failures: number): number =>
  Math.min(FIRST_RETRY_MS * 2 ** Math.max(0, failures - 1), LONGEST_RETRY_MS);

export interface DeliveryClock {
  after(ms: number): { readonly done: Promise<void>; cancel(): void };
  every(ms: number, tick: () => void): { cancel(): void };
  now(): number;
}

const WALL_CLOCK: DeliveryClock = {
  after(ms) {
    let id: ReturnType<typeof setTimeout> | undefined;
    const done = new Promise<void>((r) => {
      id = setTimeout(r, ms);
      id.unref?.();
    });
    return { cancel: () => clearTimeout(id), done };
  },
  every(ms, tick) {
    const id = setInterval(tick, ms);
    id.unref?.();
    return { cancel: () => clearInterval(id) };
  },
  now: () => Date.now(),
};

export interface ObserveOptions {
  readonly concurrency?: number | undefined;
  readonly name: string;
  readonly retries?: number | undefined;
  readonly timeout?: number | undefined;
  readonly types?: readonly string[];
}

export type DeliveryOptions = {
  readonly clock?: DeliveryClock;
  readonly context?: ExecutionContext;
  readonly handlerTimeout?: number | undefined;
  readonly leaseHeartbeatMs?: number | undefined;
  readonly leaseTtlMs?: number | undefined;
  readonly parentScope?:
    | (() => string | undefined | Promise<string | undefined>)
    | undefined;
  readonly print: (line: string) => void;
  readonly retention?: number | undefined;
  readonly stopGrace?: number | undefined;
} & (
  | { readonly records: WorkspaceRecords; readonly store?: undefined }
  | { readonly records?: undefined; readonly store: DeliveryStore }
);

type ClaimedItem = Extract<ClaimResult, { readonly kind: "claimed" }>;
type Outcome =
  | { readonly kind: "completed" | "abandoned" }
  | { readonly kind: "failed"; readonly message: string };

interface Observer {
  busy: boolean;
  readonly concurrency: number;
  dirty: boolean;
  readonly handler: Handler<unknown>;
  readonly inFlight: Set<Promise<void>>;
  readonly key: ObserverKey;
  loop: Promise<void> | undefined;
  readonly retries: number;
  readonly timeout: number;
  readonly types: readonly string[] | null;
  wakeWaiter: (() => void) | undefined;
}

interface PendingOutcome {
  readonly generation: number;
  readonly key: ObserverKey;
  readonly now: number;
  readonly observer: Observer;
  readonly outcome: OutcomeInput;
  readonly target: DeliveryTarget;
}

function resolveHeartbeatIntervalMs(
  leaseTtlMs: number,
  leaseHeartbeatMs: number | undefined
): number | undefined {
  const defaultIntervalMs = Math.max(1, Math.floor(leaseTtlMs / 3));
  if (leaseHeartbeatMs !== undefined) {
    if (!Number.isFinite(leaseHeartbeatMs) || leaseHeartbeatMs <= 0) {
      return undefined;
    }
    return leaseHeartbeatMs < leaseTtlMs ? leaseHeartbeatMs : defaultIntervalMs;
  }
  return defaultIntervalMs;
}

export class Delivery {
  readonly #observers: Observer[] = [];
  readonly #context: ExecutionContext | undefined;
  readonly #store: DeliveryStore;
  readonly #claimLease: (
    now: number,
    ttlMs: number
  ) => Promise<string | undefined>;
  readonly #renewLease: (now: number, ttlMs: number) => Promise<boolean>;
  readonly #releaseLease: () => Promise<void>;
  readonly #parentScope: DeliveryOptions["parentScope"];
  readonly #print: (line: string) => void;
  readonly #clock: DeliveryClock;
  readonly #retention: number;
  readonly #handlerTimeout: number;
  readonly #stopGrace: number;
  readonly #leaseTtlMs: number;
  readonly #leaseHeartbeatMs: number | undefined;
  readonly #stop = new AbortController();
  readonly #idleWaiters = new Set<() => void>();
  readonly #problems = new Map<string, string>();
  readonly #pendingOutcomes: PendingOutcome[] = [];
  readonly #built = ambient.snapshot();
  #claimed = false as boolean;
  #claiming: Promise<void> | undefined;
  #renewing: Promise<void> | undefined;
  #flushingOutcomes: Promise<void> | undefined;
  #generation = 0;
  #phase: "new" | "starting" | "waiting" | "running" | "stopped" = "new";
  #timer: { cancel(): void } | undefined;
  #heartbeatTimer: { cancel(): void } | undefined;
  #pruneTimer: { cancel(): void } | undefined;
  #pruning: Promise<void> | undefined;

  constructor(options: DeliveryOptions) {
    const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    if (!Number.isFinite(leaseTtlMs) || leaseTtlMs <= 0) {
      throw new RangeError(
        "Delivery: leaseTtlMs must be a positive finite number"
      );
    }
    this.#leaseTtlMs = leaseTtlMs;
    this.#leaseHeartbeatMs = resolveHeartbeatIntervalMs(
      leaseTtlMs,
      options.leaseHeartbeatMs
    );
    if (options.store === undefined) {
      const { records } = options;
      this.#store = records.deliveries;
      this.#claimLease = (now, ttlMs) => records.claimDelivery(now, ttlMs);
      this.#renewLease =
        records.renewDelivery === undefined
          ? async (now, ttlMs) =>
              (await records.deliveries.renewLease(now, ttlMs)) !== null
          : (now, ttlMs) =>
              records.renewDelivery?.(now, ttlMs) ?? Promise.resolve(false);
      this.#releaseLease = () => records.releaseDelivery();
    } else {
      const { store } = options;
      this.#store = store;
      this.#claimLease = async (now, ttlMs) => {
        const result = await store.claimLease(now, ttlMs);
        return result.kind === "claimed" ? undefined : result.holder;
      };
      this.#renewLease = async (now, ttlMs) =>
        (await store.renewLease(now, ttlMs)) !== null;
      this.#releaseLease = () => store.releaseLease();
    }
    this.#parentScope = options.parentScope;
    this.#print = options.print;
    this.#context = options.context;
    this.#clock = options.clock ?? WALL_CLOCK;
    this.#retention = options.retention ?? FAILED_RETENTION_MS;
    this.#handlerTimeout = options.handlerTimeout ?? HANDLER_TIMEOUT_MS;
    this.#stopGrace = options.stopGrace ?? STOP_GRACE_MS;
  }

  observe<T extends MarblesEvent>(
    source: Source<T>,
    handler: Handler<T>,
    options: ObserveOptions
  ): void {
    const key = sourceKey(source);
    if (key === undefined) {
      throw new TypeError("observe: the source is not something Marbles emits");
    }
    const name = validateOptions(options);
    if (
      this.#observers.some((o) => o.key.source === key && o.key.name === name)
    ) {
      throw new Error(
        `observe: an observer of ${key} named "${name}" is already declared in this workspace; give each its own name`
      );
    }
    this.#observers.push({
      busy: false,
      concurrency: options.concurrency ?? 1,
      dirty: false,
      handler: handler as Handler<unknown>,
      inFlight: new Set(),
      key: { name, source: key },
      loop: undefined,
      retries: options.retries ?? 1,
      timeout: options.timeout ?? this.#handlerTimeout,
      types: options.types === undefined ? null : [...options.types],
      wakeWaiter: undefined,
    });
  }

  async start(): Promise<void> {
    if (this.#phase !== "new") {
      return;
    }
    if (this.#observers.length === 0) {
      this.#phase = "starting";
      const cleared = await this.#clearRemovedObservers();
      if (this.#phase !== "starting") {
        return;
      }
      if (cleared) {
        this.#phase = "running";
        this.#pruneEvery();
      } else {
        this.#phase = "waiting";
        this.#pruneEvery();
        this.#timer = this.#clock.every(DELIVERY_POLL_MS, () => this.#tick());
      }
      return;
    }
    this.#phase = "starting";
    const holder = await this.#takeControl("starting");
    if (this.#phase !== "starting") {
      return;
    }
    if (holder === undefined) {
      this.#phase = "running";
      this.#startHeartbeat(this.#generation);
      this.#startConsumers();
    } else {
      this.#print(
        `[observe] not delivering here: the changes of this workspace are delivered by ${holder}; delivering here once it stops`
      );
      this.#phase = "waiting";
    }
    this.#pruneEvery();
    this.#timer = this.#clock.every(DELIVERY_POLL_MS, () => this.#tick());
  }

  wake(): void {
    if (this.#phase !== "running") {
      return;
    }
    for (const o of this.#observers) {
      if (o.loop === undefined) {
        continue;
      }
      o.dirty = true;
      notifyObserver(o);
    }
  }

  async idle(): Promise<void> {
    await Promise.resolve();
    while (!this.#isIdle()) {
      await new Promise<void>((r) => this.#idleWaiters.add(r));
      await Promise.resolve();
    }
  }

  async stop(options: { readonly grace?: number } = {}): Promise<void> {
    this.#phase = "stopped";
    this.#timer?.cancel();
    this.#heartbeatTimer?.cancel();
    this.#pruneTimer?.cancel();
    this.#timer = undefined;
    this.#heartbeatTimer = undefined;
    this.#pruneTimer = undefined;
    const grace = options.grace ?? this.#stopGrace;
    if (grace <= 0) {
      this.#stop.abort(new Error("delivery stopped"));
    }
    this.#wakeAll();
    try {
      await this.#claiming;
      await this.#renewing;
      await this.#pruning;
      await this.#flushingOutcomes;
      await Promise.allSettled(
        this.#observers.flatMap((o) => (o.loop === undefined ? [] : [o.loop]))
      );
      const active = this.#observers.flatMap((o) => [...o.inFlight]);
      if (grace > 0 && active.length > 0) {
        const waiting = this.#clock.after(grace);
        await Promise.race([Promise.allSettled(active), waiting.done]);
        waiting.cancel();
      }
      if (grace > 0) {
        await this.#flushPendingOutcomes();
      }
    } finally {
      if (!this.#stop.signal.aborted) {
        this.#stop.abort(new Error("delivery stopped"));
      }
      this.#wakeAll();
      await Promise.allSettled(
        this.#observers.flatMap((o) => (o.loop === undefined ? [] : [o.loop]))
      );
      await this.#release();
      this.#notifyIdle();
    }
  }

  #wakeAll(): void {
    for (const o of this.#observers) {
      notifyObserver(o);
    }
  }

  #isIdle(): boolean {
    return (
      this.#claiming === undefined &&
      this.#renewing === undefined &&
      this.#flushingOutcomes === undefined &&
      this.#pruning === undefined &&
      this.#observers.every(
        (o) => !(o.busy || o.dirty) && o.inFlight.size === 0
      )
    );
  }

  #notifyIdle(): void {
    if (!this.#isIdle()) {
      return;
    }
    for (const resolve of this.#idleWaiters) {
      resolve();
    }
    this.#idleWaiters.clear();
  }

  #startHeartbeat(generation: number): void {
    this.#heartbeatTimer?.cancel();
    this.#heartbeatTimer = undefined;
    if (this.#leaseHeartbeatMs === undefined) {
      return;
    }
    this.#heartbeatTimer = this.#clock.every(this.#leaseHeartbeatMs, () => {
      if (
        this.#phase !== "running" ||
        !this.#claimed ||
        generation !== this.#generation ||
        this.#renewing !== undefined
      ) {
        return;
      }
      this.#renewing = this.#built(() =>
        current.exit(async () => {
          try {
            const kept = await this.#renewLease(
              this.#clock.now(),
              this.#leaseTtlMs
            );
            if (generation !== this.#generation || this.#phase !== "running") {
              return;
            }
            this.#problems.delete("lease");
            if (!kept) {
              this.#lostLease();
            }
          } catch (error) {
            this.#report("lease", `[observe] lease renewal: ${String(error)}`);
          } finally {
            this.#renewing = undefined;
            this.#notifyIdle();
          }
        })
      );
    });
  }

  #lostLease(): void {
    this.#print(
      "[observe] delivery lease expired or was taken by another engine; waiting to reclaim"
    );
    this.#heartbeatTimer?.cancel();
    this.#heartbeatTimer = undefined;
    this.#claimed = false;
    this.#generation += 1;
    this.#pendingOutcomes.length = 0;
    if (this.#phase === "running") {
      this.#phase = "waiting";
      for (const observer of this.#observers) {
        observer.dirty = false;
      }
      this.#wakeAll();
    }
  }

  #startConsumers(): void {
    const generation = this.#generation;
    for (const o of this.#observers) {
      o.busy = true;
      o.loop = this.#built(() =>
        current.exit(() =>
          this.#context === undefined
            ? this.#consume(o, generation)
            : inContext(this.#context, () => this.#consume(o, generation))
        )
      );
    }
  }

  async *#eventsFor(
    o: Observer,
    generation: number
  ): AsyncGenerator<ClaimedItem> {
    while (this.#phase === "running" && generation === this.#generation) {
      o.busy = true;
      o.dirty = false;
      if (o.inFlight.size >= o.concurrency) {
        await this.#wait(o, null);
        continue;
      }
      let claimed: ClaimResult;
      try {
        claimed = await this.#store.claimNext(o.key, this.#clock.now());
        this.#problems.delete("poll");
      } catch (error) {
        this.#report("poll", `[observe] ${String(error)}`);
        await this.#park(o, null);
        continue;
      }
      if (claimed.kind === "unclaimed") {
        this.#dropped(o, "claiming its next event");
        return;
      }
      if (claimed.kind === "claimed") {
        if (
          this.#phase !== "running" ||
          this.#stop.signal.aborted ||
          generation !== this.#generation
        ) {
          await this.#unclaim(o, claimed, generation);
          return;
        }
        yield claimed;
        continue;
      }
      if (!o.dirty) {
        await this.#park(o, claimed.nextRetryAt);
      }
    }
  }

  async #park(o: Observer, nextRetryAt: number | null): Promise<void> {
    o.busy = false;
    this.#notifyIdle();
    await this.#wait(o, nextRetryAt);
  }

  async #consume(o: Observer, generation: number): Promise<void> {
    try {
      for await (const item of this.#eventsFor(o, generation)) {
        if (
          this.#phase !== "running" ||
          this.#stop.signal.aborted ||
          generation !== this.#generation
        ) {
          await this.#unclaim(o, item, generation);
          break;
        }
        const task = this.#handle(o, item, generation).finally(() => {
          o.inFlight.delete(task);
          o.dirty =
            this.#phase === "running" && generation === this.#generation;
          notifyObserver(o);
          this.#notifyIdle();
        });
        o.inFlight.add(task);
      }
    } finally {
      o.busy = false;
      o.dirty = false;
      o.loop = undefined;
      this.#notifyIdle();
    }
  }

  async #wait(o: Observer, nextRetryAt: number | null): Promise<void> {
    if (this.#phase !== "running" || o.dirty) {
      return;
    }
    const { promise: woken, resolve } = Promise.withResolvers<void>();
    o.wakeWaiter = resolve;
    const retry =
      nextRetryAt === null
        ? undefined
        : this.#clock.after(Math.max(0, nextRetryAt - this.#clock.now()));
    retry?.done.then(() => {
      if (this.#phase === "running") {
        o.busy = true;
      }
      resolve();
    });
    await woken;
    retry?.cancel();
    if (o.wakeWaiter === resolve) {
      o.wakeWaiter = undefined;
    }
  }

  async #unclaim(
    o: Observer,
    item: ClaimedItem,
    generation: number
  ): Promise<void> {
    if (!this.#claimed || generation !== this.#generation) {
      return;
    }
    try {
      const released = await this.#store.releaseClaim(
        o.key,
        { id: item.id, scope: item.scope },
        item.attempts,
        this.#clock.now()
      );
      if (!released) {
        this.#dropped(o, "releasing an unrun event");
      }
    } catch (error) {
      this.#report("poll", `[observe] ${String(error)}`);
    }
  }

  async #handle(
    o: Observer,
    item: ClaimedItem,
    generation: number
  ): Promise<void> {
    const outcome = await this.#call(o, item, generation);
    if (
      outcome.kind === "abandoned" ||
      this.#stop.signal.aborted ||
      generation !== this.#generation
    ) {
      return;
    }
    const now = this.#clock.now();
    const input = this.#outcomeInput(o, item, outcome, now);
    const target: DeliveryTarget = { id: item.id, scope: item.scope };
    try {
      const saved = await this.#store.recordOutcome(o.key, target, input, now);
      if (!saved) {
        this.#dropped(o, "recording its outcome");
      }
    } catch (error) {
      this.#report("poll", `[observe] ${String(error)}`);
      if (this.#claimed && generation === this.#generation) {
        this.#pendingOutcomes.push({
          generation,
          key: o.key,
          now,
          observer: o,
          outcome: input,
          target,
        });
      }
    }
  }

  async #flushPendingOutcomes(): Promise<void> {
    while (this.#claimed && this.#pendingOutcomes.length > 0) {
      const [next] = this.#pendingOutcomes;
      if (next === undefined) {
        break;
      }
      if (next.generation !== this.#generation) {
        this.#pendingOutcomes.shift();
        continue;
      }
      try {
        const saved = await this.#store.recordOutcome(
          next.key,
          next.target,
          next.outcome,
          next.now
        );
        if (!saved) {
          this.#dropped(next.observer, "recording its outcome");
          return;
        }
        this.#pendingOutcomes.shift();
        this.#problems.delete("poll");
        if (next.outcome.kind === "retry" && this.#phase === "running") {
          next.observer.dirty = true;
          notifyObserver(next.observer);
        }
      } catch (error) {
        this.#report("poll", `[observe] ${String(error)}`);
        return;
      }
    }
  }

  #outcomeInput(
    o: Observer,
    item: ClaimedItem,
    outcome: Outcome,
    now: number
  ): OutcomeInput {
    if (outcome.kind !== "failed") {
      return { kind: "succeeded" };
    }
    const max = 1 + o.retries;
    const head = `[observe] ${o.key.name} (${o.key.source}) failed on ${item.event.type} ${item.id} (attempt ${String(item.attempts)} of ${String(max)}`;
    if (item.attempts < max) {
      const delay = retryDelay(item.attempts);
      this.#print(
        `${head}; trying again in ${seconds(delay)}): ${outcome.message}`
      );
      return { error: outcome.message, kind: "retry", retryAt: now + delay };
    }
    this.#print(`${head}; giving up): ${outcome.message}`);
    return { error: outcome.message, failedAt: now, kind: "failed" };
  }

  async #propagate(
    o: Observer,
    item: ClaimedItem,
    signal: AbortSignal,
    generation: number
  ): Promise<void> {
    if (signal.aborted || generation !== this.#generation) {
      return;
    }
    const target = await this.#parentScope?.();
    if (
      target === undefined ||
      signal.aborted ||
      generation !== this.#generation
    ) {
      return;
    }
    const saved = await this.#store.addReceiver(
      { id: item.id, scope: item.scope },
      target,
      this.#clock.now()
    );
    if (!saved && generation === this.#generation) {
      this.#dropped(o, "propagating an event");
    }
  }

  async #call(
    o: Observer,
    item: ClaimedItem,
    generation: number
  ): Promise<Outcome> {
    if (this.#stop.signal.aborted || generation !== this.#generation) {
      return { kind: "abandoned" };
    }
    const timeout = new AbortController();
    const signal = AbortSignal.any([timeout.signal, this.#stop.signal]);
    let finished = false as boolean;
    let propagating: Promise<void> | undefined;
    const propagate = (): Promise<void> => {
      if (finished || signal.aborted || generation !== this.#generation) {
        return Promise.resolve();
      }
      if (propagating === undefined) {
        propagating = this.#propagate(o, item, signal, generation);
        propagating.catch(() => undefined);
      }
      return propagating;
    };
    const ev: DeliveredEvent = {
      ...structuredClone(item.event),
      propagate,
      signal,
    };
    const finishPropagating = async (): Promise<void> => {
      finished = true;
      if (propagating !== undefined) {
        await propagating.catch((e: unknown) => {
          this.#report("poll", `[observe] ${String(e)}`);
        });
      }
    };
    const settled: Promise<Outcome> = Promise.resolve()
      .then(() =>
        withinDurableContext(["observer", o.key.source, o.key.name], () =>
          o.handler(ev)
        )
      )
      .then(
        async (): Promise<Outcome> => {
          await finishPropagating();
          return { kind: "completed" };
        },
        async (e: unknown): Promise<Outcome> => {
          await finishPropagating();
          return {
            kind: "failed",
            message: e instanceof Error ? e.message : String(e),
          };
        }
      );
    const limit = this.#clock.after(o.timeout);
    const { promise: stopped, resolve: stop } =
      Promise.withResolvers<Outcome>();
    const onStop = () => stop({ kind: "abandoned" });
    this.#stop.signal.addEventListener("abort", onStop, { once: true });
    const outcome = await Promise.race([
      settled,
      stopped,
      limit.done.then((): Outcome => {
        const message = `the handler did not finish within ${seconds(o.timeout)}`;
        timeout.abort(new Error(message));
        return { kind: "failed", message };
      }),
    ]);
    finished = true;
    this.#stop.signal.removeEventListener("abort", onStop);
    limit.cancel();
    if (timeout.signal.aborted) {
      settled.catch(() => undefined);
      return outcome;
    }
    return this.#stop.signal.aborted ? { kind: "abandoned" } : outcome;
  }

  #dropped(o: Observer, what: string): void {
    this.#print(
      `[observe] ${o.key.name} (${o.key.source}): not ${what}: this engine no longer delivers this workspace's changes`
    );
    this.#heartbeatTimer?.cancel();
    this.#heartbeatTimer = undefined;
    this.#claimed = false;
    this.#generation += 1;
    this.#pendingOutcomes.length = 0;
    if (this.#phase === "running") {
      this.#phase = "waiting";
      for (const observer of this.#observers) {
        observer.dirty = false;
      }
      this.#wakeAll();
    }
  }

  async #clearRemovedObservers(): Promise<boolean> {
    const holder = await this.#claimLease(this.#clock.now(), this.#leaseTtlMs);
    if (holder !== undefined) {
      return false;
    }
    this.#claimed = true;
    try {
      if (this.#phase === "starting" || this.#phase === "waiting") {
        return await this.#store.syncObservers([], this.#clock.now());
      }
      return false;
    } finally {
      await this.#release();
    }
  }

  async #takeControl(
    expect: "starting" | "waiting"
  ): Promise<string | undefined> {
    const holder = await this.#claimLease(this.#clock.now(), this.#leaseTtlMs);
    if (holder !== undefined) {
      return holder;
    }
    this.#claimed = true;
    let ok = false;
    try {
      if (this.#phase === expect) {
        const now = this.#clock.now();
        await this.#store
          .pruneFailed(now - this.#retention, now)
          .catch((e: unknown) => {
            this.#report("prune", `[observe] cleanup: ${String(e)}`);
          });
        if (this.#phase === expect) {
          const synced = await this.#store.syncObservers(
            this.#observers.map((o) => ({ ...o.key, types: o.types })),
            this.#clock.now()
          );
          ok = synced && this.#phase === expect;
          if (ok) {
            this.#generation += 1;
          }
        }
      }
    } finally {
      if (!ok) {
        await this.#release();
      }
    }
    return undefined;
  }

  async #release(): Promise<void> {
    this.#heartbeatTimer?.cancel();
    this.#heartbeatTimer = undefined;
    if (this.#claimed) {
      await this.#releaseLease();
      this.#claimed = false;
    }
  }

  #tick(): void {
    if (this.#phase === "running") {
      if (
        this.#pendingOutcomes.length > 0 &&
        this.#flushingOutcomes === undefined
      ) {
        this.#flushingOutcomes = this.#flushPendingOutcomes().finally(() => {
          this.#flushingOutcomes = undefined;
          this.wake();
          this.#notifyIdle();
        });
      } else {
        this.wake();
      }
    } else if (this.#phase === "waiting" && this.#claiming === undefined) {
      this.#claiming = this.#claimWaiting().finally(() => {
        this.#claiming = undefined;
        this.#notifyIdle();
      });
    }
  }

  async #claimWaiting(): Promise<void> {
    if (this.#observers.length === 0) {
      try {
        const cleared = await this.#clearRemovedObservers();
        if (cleared && this.#phase === "waiting") {
          this.#phase = "running";
          this.#timer?.cancel();
          this.#timer = undefined;
        }
      } catch (error) {
        this.#report("poll", `[observe] ${String(error)}`);
      }
      return;
    }
    try {
      if ((await this.#takeControl("waiting")) !== undefined) {
        return;
      }
    } catch (error) {
      this.#report("poll", `[observe] ${String(error)}`);
      return;
    }
    await Promise.allSettled(
      this.#observers.flatMap((o) => (o.loop === undefined ? [] : [o.loop]))
    );
    if (this.#phase === "waiting") {
      this.#print(
        "[observe] delivering here: the engine that delivered let go"
      );
      this.#phase = "running";
      this.#startHeartbeat(this.#generation);
      this.#startConsumers();
    }
  }

  #pruneEvery(): void {
    const ms = Math.min(
      PRUNE_EVERY_MS,
      Math.max(1, Math.floor(this.#retention / 2))
    );
    const run = () => {
      if (this.#pruning !== undefined || this.#phase === "stopped") {
        return;
      }
      const now = this.#clock.now();
      this.#pruning = this.#built(() =>
        current.exit(() =>
          this.#store.pruneFailed(now - this.#retention, now).then(
            () => {
              this.#problems.delete("prune");
            },
            (e: unknown) => {
              this.#report("prune", `[observe] cleanup: ${String(e)}`);
            }
          )
        )
      ).finally(() => {
        this.#pruning = undefined;
        this.#notifyIdle();
      });
    };
    this.#pruneTimer = this.#clock.every(ms, run);
    run();
  }

  #report(slot: string, line: string): void {
    if (this.#problems.get(slot) !== line) {
      this.#problems.set(slot, line);
      this.#print(line);
    }
  }
}

function validateOptions(o: ObserveOptions): string {
  const name = o.name.trim();
  const bad =
    (name === "" && "name cannot be blank") ||
    (o.timeout !== undefined &&
      !(Number.isFinite(o.timeout) && o.timeout > 0) &&
      "timeout is a number of ms above 0") ||
    (o.retries !== undefined &&
      !(Number.isInteger(o.retries) && o.retries >= 0) &&
      "retries is an integer of 0 or more") ||
    (o.concurrency !== undefined &&
      !(Number.isInteger(o.concurrency) && o.concurrency >= 1) &&
      "concurrency is an integer of 1 or more");
  if (bad) {
    throw new TypeError(`observe: an observer's ${bad}`);
  }
  return name;
}

function notifyObserver(o: Observer): void {
  const waiter = o.wakeWaiter;
  o.wakeWaiter = undefined;
  waiter?.();
}

const seconds = (ms: number): string => `${String(Math.round(ms / 1000))}s`;
