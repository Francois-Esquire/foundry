import { Effect, Exit, PubSub, Result, Scope, Stream } from "effect";
import { type ClockNow, isoTimestamp } from "../clock";
import type { JsonValue } from "../json-value";
import { getOwnEntry } from "../own-entry";
import type { ChannelEvent, ErrorShape, SuspensionState } from "../schema";
import {
  CustomEvent,
  StepAbortedEvent,
  StepBailedEvent,
  StepCompleteEvent,
  StepFailedEvent,
  StepPausedEvent,
  StepProgressEvent,
  StepResumedEvent,
  StepSkippedEvent,
  StepStartedEvent,
  StepSuspendedEvent,
} from "../schema";
import type { LogCallback, TelemetryLogEntry } from "../telemetry";
import { MessageLog } from "./channel-log";
import type { SnapshotState, StepStatus } from "./snapshot";
import { Snapshot } from "./snapshot";

export type { ChannelEvent, SuspensionState } from "../schema";

export interface SuspensionRequest {
  readonly bindRequest?: boolean;
  readonly correlationId?: string;
  readonly kind?: string;
  readonly meta?: Record<string, unknown>;
  readonly name: string;
  readonly reason: string;
  readonly request?: JsonValue;
}

export type ChunkPayload<S = unknown> =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "data"; readonly data: S };

export interface ChannelChunk<S = unknown> {
  readonly at: string;
  readonly path: readonly string[];
  readonly payload: ChunkPayload<S>;
  readonly stepId: string;
}

export type ChannelMessage<S = unknown> =
  | { readonly _tag: "event"; readonly event: ChannelEvent }
  | { readonly _tag: "chunk"; readonly chunk: ChannelChunk<S> };

export interface PubSubChannel<A> {
  /** @internal */
  readonly publish: (a: A) => Effect.Effect<void>;
  /** @internal */
  readonly pubsub: PubSub.PubSub<A>;
  readonly push: (a: A) => void;
  /** @internal */
  readonly stream: Stream.Stream<A>;
}

export interface ChannelsOptions {
  readonly historyCapacity?: number;
  readonly now?: ClockNow;
}

export class Channels<S = unknown> {
  readonly events: PubSubChannel<ChannelEvent>;
  readonly chunks: PubSubChannel<ChannelChunk<S>>;
  readonly #isClosed: () => boolean;
  readonly #log: MessageLog<ChannelMessage<S>>;
  readonly #now: ClockNow;
  readonly #scope: Scope.Scope;
  readonly #snapshot: Snapshot;
  #stream: ReadableStream<ChannelMessage<S>> | undefined;
  #onLog: LogCallback | undefined;
  #onProgress: ((value: number, path: readonly string[]) => void) | undefined;

  private constructor(args: {
    events: PubSubChannel<ChannelEvent>;
    chunks: PubSubChannel<ChannelChunk<S>>;
    isClosed: () => boolean;
    now: ClockNow;
    scope: Scope.Scope;
    snapshot: Snapshot;
    log: MessageLog<ChannelMessage<S>>;
  }) {
    this.events = args.events;
    this.chunks = args.chunks;
    this.#isClosed = args.isClosed;
    this.#log = args.log;
    this.#now = args.now;
    this.#scope = args.scope;
    this.#snapshot = args.snapshot;
  }

  /**
   * Lazily subscribes to the channel message log; replay for late readers is
   * bounded by `historyCapacity` (0 disables pre-subscription replay).
   */
  get stream(): ReadableStream<ChannelMessage<S>> {
    this.#stream ??= this.subscribe();
    return this.#stream;
  }

  get historyCapacity(): number {
    return this.#log.capacity;
  }

  setHistoryCapacity(capacity: number): void {
    this.#log.setCapacity(capacity);
  }

  nowIso(): string {
    return isoTimestamp(this.#now);
  }

  setLogCallback(onLog: LogCallback): void {
    this.#onLog = onLog;
  }

  setProgressCallback(
    onProgress: (value: number, path: readonly string[]) => void
  ): void {
    this.#onProgress = onProgress;
  }

  emitLog(entry: TelemetryLogEntry): void {
    this.#onLog?.(entry);
  }

  get snapshot(): Snapshot {
    return this.#snapshot;
  }

  /** @internal */
  static make<Chunk = unknown>(
    snapshot: Snapshot,
    options: ChannelsOptions = {}
  ): Effect.Effect<Channels<Chunk>, never, Scope.Scope> {
    return Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const eventsPubSub = yield* Effect.acquireRelease(
        PubSub.unbounded<ChannelEvent>(),
        (h) => PubSub.shutdown(h)
      );
      const chunksPubSub = yield* Effect.acquireRelease(
        PubSub.unbounded<ChannelChunk<Chunk>>(),
        (h) => PubSub.shutdown(h)
      );

      let closed = false;
      const log = new MessageLog<ChannelMessage<Chunk>>(
        options.historyCapacity
      );

      const enqueue = (msg: ChannelMessage<Chunk>): void => {
        if (closed) {
          return;
        }
        log.record(msg);
      };

      const events: PubSubChannel<ChannelEvent> = {
        publish: (event) =>
          Effect.gen(function* () {
            yield* snapshot.applyEventEffect(event);
            enqueue({ _tag: "event", event });
            yield* PubSub.publish(eventsPubSub, event);
          }),
        pubsub: eventsPubSub,
        push: (event) => {
          snapshot.applyEvent(event);
          enqueue({ _tag: "event", event });
          Effect.runSync(PubSub.publish(eventsPubSub, event));
        },
        stream: Stream.fromPubSub(eventsPubSub),
      };

      const chunks: PubSubChannel<ChannelChunk<Chunk>> = {
        publish: (chunk) =>
          Effect.sync(() => {
            enqueue({ _tag: "chunk", chunk });
          }).pipe(Effect.andThen(PubSub.publish(chunksPubSub, chunk))),
        pubsub: chunksPubSub,
        push: (chunk) => {
          enqueue({ _tag: "chunk", chunk });
          Effect.runSync(PubSub.publish(chunksPubSub, chunk));
        },
        stream: Stream.fromPubSub(chunksPubSub),
      };

      const instance = new Channels<Chunk>({
        chunks,
        events,
        isClosed: () => closed,
        log,
        now: options.now ?? Date.now,
        scope,
        snapshot,
      });

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          closed = true;
          log.close();
        })
      );

      return instance;
    });
  }

  fork(): this {
    return this;
  }

  subscribe(signal?: AbortSignal): ReadableStream<ChannelMessage<S>> {
    return this.#log.subscribe(signal);
  }

  #base(
    path: readonly string[],
    name: string,
    attempt: number
  ): { path: readonly string[]; name: string; attempt: number; at: string } {
    return { at: this.nowIso(), attempt, name, path };
  }

  started(path: readonly string[], name: string, attempt: number): void {
    this.events.push(
      StepStartedEvent.parse({
        _tag: "step.started",
        ...this.#base(path, name, attempt),
      })
    );
  }

  complete(
    path: readonly string[],
    name: string,
    attempt: number,
    value: unknown,
    inputDigest?: string
  ): void {
    this.events.push(
      StepCompleteEvent.parse({
        _tag: "step.complete",
        ...this.#base(path, name, attempt),
        ...(inputDigest === undefined ? {} : { inputDigest }),
        value,
      })
    );
  }

  failed(
    path: readonly string[],
    name: string,
    attempt: number,
    error: ErrorShape
  ): void {
    this.events.push(
      StepFailedEvent.parse({
        _tag: "step.failed",
        ...this.#base(path, name, attempt),
        error,
      })
    );
  }

  bailed(
    path: readonly string[],
    name: string,
    attempt: number,
    bail: unknown
  ): void {
    this.events.push(
      StepBailedEvent.parse({
        _tag: "step.bailed",
        ...this.#base(path, name, attempt),
        bail,
      })
    );
  }

  suspended(
    path: readonly string[],
    name: string,
    attempt: number,
    suspension: SuspensionState
  ): void {
    this.events.push(
      StepSuspendedEvent.parse({
        _tag: "step.suspended",
        ...this.#base(path, name, attempt),
        suspension,
      })
    );
  }

  paused(
    path: readonly string[],
    name: string,
    attempt: number,
    reason?: string
  ): void {
    this.events.push(
      StepPausedEvent.parse({
        _tag: "step.paused",
        ...this.#base(path, name, attempt),
        ...(reason === undefined ? {} : { reason }),
      })
    );
  }

  resumed(path: readonly string[], name: string, attempt: number): void {
    this.events.push(
      StepResumedEvent.parse({
        _tag: "step.resumed",
        ...this.#base(path, name, attempt),
      })
    );
  }

  skipped(
    path: readonly string[],
    name: string,
    attempt: number,
    reason?: string
  ): void {
    this.events.push(
      StepSkippedEvent.parse({
        _tag: "step.skipped",
        ...this.#base(path, name, attempt),
        ...(reason === undefined ? {} : { reason }),
      })
    );
  }

  aborted(
    path: readonly string[],
    name: string,
    attempt: number,
    reason?: unknown
  ): void {
    this.events.push(
      StepAbortedEvent.parse({
        _tag: "step.aborted",
        ...this.#base(path, name, attempt),
        ...(reason === undefined ? {} : { reason }),
      })
    );
  }

  progress(
    path: readonly string[],
    name: string,
    attempt: number,
    value: number
  ): void {
    this.events.push(
      StepProgressEvent.parse({
        _tag: "step.progress",
        ...this.#base(path, name, attempt),
        value,
      })
    );
    this.#onProgress?.(value, path);
  }

  custom(
    type: string,
    stepId: string,
    path: readonly string[],
    payload?: unknown
  ): void {
    this.events.push(
      CustomEvent.parse({
        _tag: "custom",
        at: this.nowIso(),
        path,
        stepId,
        type,
        ...(payload === undefined ? {} : { payload }),
      })
    );
  }

  /** @internal */
  outputFor<O = unknown>(path: readonly string[]): Stream.Stream<O> {
    return this.events.stream.pipe(
      Stream.filterMap((event) => {
        if (event._tag !== "step.complete") {
          return Result.failVoid;
        }
        if (!Channels.#eventMatchesPath(event, path)) {
          return Result.failVoid;
        }
        return Result.succeed(event.value as O);
      })
    );
  }

  /** @internal */
  progressFor(path: readonly string[]): Stream.Stream<number> {
    return this.events.stream.pipe(
      Stream.filterMap((event) => {
        if (event._tag !== "step.progress") {
          return Result.failVoid;
        }
        if (!Channels.#eventMatchesPath(event, path)) {
          return Result.failVoid;
        }
        return Result.succeed(event.value);
      })
    );
  }

  /** @internal */
  subscribeStatus(
    path: readonly string[]
  ): Effect.Effect<Stream.Stream<StepStatus>, never, Scope.Scope> {
    const { pubsub } = this.events;
    return Effect.map(PubSub.subscribe(pubsub), (dequeue) =>
      this.#statusStream(Stream.fromSubscription(dequeue), path)
    );
  }

  /** @internal */
  subscribeOutput<O = unknown>(
    path: readonly string[]
  ): Effect.Effect<Stream.Stream<O>, never, Scope.Scope> {
    const { pubsub } = this.events;
    return Effect.map(PubSub.subscribe(pubsub), (dequeue) =>
      Stream.fromSubscription(dequeue).pipe(
        Stream.filterMap((event) => {
          if (event._tag !== "step.complete") {
            return Result.failVoid;
          }
          if (!Channels.#eventMatchesPath(event, path)) {
            return Result.failVoid;
          }
          return Result.succeed(event.value as O);
        })
      )
    );
  }

  /** @internal */
  statusFor(path: readonly string[]): Stream.Stream<StepStatus> {
    return this.#statusStream(this.events.stream, path);
  }

  #statusStream(
    source: Stream.Stream<ChannelEvent>,
    path: readonly string[]
  ): Stream.Stream<StepStatus> {
    const key = path.join(".");
    const seed: SnapshotState = Effect.runSync(this.#snapshot.current);
    const seedStatus: StepStatus =
      getOwnEntry(seed.steps, key)?.status ?? "pending";
    return source.pipe(
      Stream.mapAccum(
        () => ({ state: seed, status: seedStatus }),
        (acc, event) => {
          const state = Snapshot.apply(acc.state, event);
          const status: StepStatus =
            getOwnEntry(state.steps, key)?.status ?? "pending";
          const out = status === acc.status ? [] : [status];
          return [{ state, status }, out] as const;
        }
      )
    );
  }

  static #eventMatchesPath(
    event: ChannelEvent,
    path: readonly string[]
  ): boolean {
    if (event._tag === "custom") {
      return false;
    }
    const eventPath = event.path;
    if (eventPath.length !== path.length) {
      return false;
    }
    for (let i = 0; i < path.length; i += 1) {
      if (eventPath[i] !== path[i]) {
        return false;
      }
    }
    return true;
  }

  chunksFor(
    stepId: string,
    signal?: AbortSignal,
    path?: readonly string[]
  ): ReadableStream<ChunkPayload<S>> {
    if (this.#isClosed() || signal?.aborted) {
      return new ReadableStream<ChunkPayload<S>>({
        start(controller) {
          controller.close();
        },
      });
    }
    const { pubsub } = this.chunks;
    const scope = Effect.runSync(Scope.fork(this.#scope, "sequential"));
    const subscription = Effect.runSync(
      PubSub.subscribe(pubsub).pipe(Scope.provide(scope))
    );

    let closed = false;
    let controllerRef: ReadableStreamDefaultController<ChunkPayload<S>> | null =
      null;

    const finalize = (): void => {
      if (closed) {
        return;
      }
      closed = true;
      signal?.removeEventListener("abort", close);
      if (controllerRef) {
        try {
          controllerRef.close();
        } catch {
          controllerRef = null;
        }
        controllerRef = null;
      }
    };

    const close = (): void => {
      if (closed) {
        return;
      }
      finalize();
      Effect.runFork(Scope.close(scope, Exit.void));
    };

    Effect.runSync(
      Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          finalize();
        })
      )
    );

    return new ReadableStream<ChunkPayload<S>>({
      cancel() {
        close();
      },
      start(controller) {
        controllerRef = controller;
        if (closed) {
          controller.close();
          controllerRef = null;
          return;
        }
        if (signal?.aborted) {
          close();
          return;
        }
        signal?.addEventListener("abort", close, { once: true });

        Effect.runSync(
          Effect.forkIn(
            Effect.gen(function* () {
              while (!closed) {
                const next = yield* PubSub.take(subscription);
                if (closed) {
                  return;
                }
                const matches = path
                  ? samePath(next.path, path)
                  : next.stepId === stepId;
                if (!matches) {
                  continue;
                }
                try {
                  controller.enqueue(next.payload);
                } catch {
                  return;
                }
              }
            }),
            scope
          )
        );
      },
    });
  }
}

function samePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((segment, i) => segment === b[i]);
}
