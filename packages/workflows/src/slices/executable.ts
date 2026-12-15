import type { JsonValue } from "@foundry/lib/json";
import type { Schedule, Scope } from "effect";

import { Clock, Effect, HashMap, Option, Ref } from "effect";
import { type ClockNow, isoTimestamp } from "../clock";
import {
  isControlSignal,
  isSuspendSignal,
  SuspendSignal,
} from "../control-signals";
import {
  errorToShape,
  resolveInput,
  runEffectPromise,
} from "../effect-interop";
import { isJsonValue } from "../json-value";
import { defineOwnEntry, getOwnEntry } from "../own-entry";
import { parseDuration, toSchedule } from "../retry-schedule";
import type { Step, StepContext } from "../step";
import {
  computeSuspensionKey,
  digestStepInput,
  matchesInputDigest,
  parseSuspensionOccurrenceKey,
  resolveOccurrenceIdentity,
  type SuspensionResolveOptions,
  suspensionOccurrenceKey,
} from "../suspension-key";
import type { Bail, Duration, RetryPolicy, Unsubscribe } from "../types";
import {
  isBail,
  isNonSerializableValueError,
  isStepBailError,
  StepBailError,
} from "../types";
import type { Channels, SuspensionRequest, SuspensionState } from "./channels";
import type { Composer, ParallelEntry, ParallelOptions } from "./composer";
import type { StepSnapshot } from "./snapshot";

// biome-ignore lint/performance/noBarrelFile: Preserve SuspendSignal compatibility exports from slices/executable.
export { isSuspendSignal, SuspendSignal } from "../control-signals";

export interface BaseContext {
  readonly name: string;
}

export interface ExecutableConfig {
  readonly blocking: boolean;
  readonly maxAttempts: number;
  readonly retry?: RetryPolicy;
  readonly timeout?: Duration;
}

const defaultConfig: ExecutableConfig = {
  blocking: true,
  maxAttempts: 1,
};

export interface TurnHooks {
  readonly afterStep?: (path: readonly string[]) => Effect.Effect<void, Error>;
  readonly beforeStep?: (path: readonly string[]) => Effect.Effect<void, Error>;
  readonly shouldYield?: () => boolean;
}

function createLinkedAbortController(parentSignal: AbortSignal): {
  readonly controller: AbortController;
  readonly detach: () => void;
} {
  const controller = new AbortController();
  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
    return { controller, detach: () => undefined };
  }
  const propagateAbort = (): void => {
    if (!controller.signal.aborted) {
      controller.abort(parentSignal.reason);
    }
  };
  const detach = (): void => {
    parentSignal.removeEventListener("abort", propagateAbort);
  };
  parentSignal.addEventListener("abort", propagateAbort, { once: true });
  controller.signal.addEventListener("abort", detach, { once: true });
  return { controller, detach };
}

function freezeJsonSnapshot<T extends JsonValue>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return Object.freeze(
      value.map((item) => freezeJsonSnapshot(item))
    ) as unknown as T;
  }
  const clone: Record<string, JsonValue> = {};
  const source = value as Readonly<Record<string, JsonValue>>;
  for (const key of Object.keys(source)) {
    const entry = source[key];
    if (entry !== undefined) {
      defineOwnEntry(clone, key, freezeJsonSnapshot(entry));
    }
  }
  return Object.freeze(clone) as unknown as T;
}

export interface Witness {
  readonly channels: Channels;
  readonly composer?: Composer;
}

export interface DriveOptions<I> {
  readonly assertResult?: (value: unknown) => void;
  readonly ctxExtension?: object;
  readonly input?: I;
  readonly stepMode?: boolean;
}

function lookupKeys(
  path: readonly string[],
  name: string
): readonly [string, string] {
  const siblingNs = path.slice(0, -1).join(".");
  const siblingKey = siblingNs.length > 0 ? `${siblingNs}.${name}` : name;
  const childKey = path.length > 0 ? `${path.join(".")}.${name}` : name;
  return [siblingKey, childKey];
}

async function runBody<O>(
  execute: (
    input: unknown,
    ctx: StepContext<unknown, O>
  ) =>
    | Promise<O | Bail<unknown>>
    | AsyncGenerator<unknown, O | Bail<unknown>, unknown>,
  input: unknown,
  ctx: StepContext<unknown, O>,
  signal: AbortSignal,
  name: string
): Promise<O | Bail<unknown>> {
  const result = execute(input, ctx);
  if (typeof result === "object" && Symbol.asyncIterator in result) {
    const iter = result;
    try {
      for (;;) {
        if (signal.aborted) {
          await iter.return(undefined as never).catch(() => undefined);
          throw new Error(`Step "${name}" aborted`);
        }
        const next = await iter.next();
        if (next.done) {
          return next.value;
        }
        ctx.write(next.value);
      }
    } catch (err) {
      await iter.return(undefined as never).catch(() => undefined);
      throw err;
    }
  }
  return await result;
}

export class Executable<I = unknown, X extends BaseContext = BaseContext> {
  readonly input: I;
  readonly name: string;
  readonly path: readonly string[];
  readonly context: X;

  readonly config: ExecutableConfig;
  readonly #controller: AbortController;
  readonly #detachParentAbort: () => void;
  readonly #disarmScopeAbort: () => void;
  readonly #now: ClockNow;
  readonly #captureParentAttempt: (() => Set<string> | undefined) | undefined;
  #activeAttemptChildren: Set<string> | undefined;
  #activeAttemptSignal: AbortSignal | undefined;
  readonly #resolutions: Ref.Ref<HashMap.HashMap<string, unknown>>;
  readonly #turnHooks: { current: TurnHooks | undefined };

  private constructor(args: {
    input: I;
    name: string;
    path: readonly string[];
    context: X;
    config: ExecutableConfig;
    controller: AbortController;
    detachParentAbort?: () => void;
    disarmScopeAbort: () => void;
    now: ClockNow;
    captureParentAttempt?: () => Set<string> | undefined;
    resolutions: Ref.Ref<HashMap.HashMap<string, unknown>>;
    turnHooks: { current: TurnHooks | undefined };
  }) {
    this.input = args.input;
    this.name = args.name;
    this.path = args.path;
    this.context = args.context;
    this.config = args.config;
    this.#controller = args.controller;
    this.#detachParentAbort = args.detachParentAbort ?? (() => undefined);
    this.#disarmScopeAbort = args.disarmScopeAbort;
    this.#now = args.now;
    this.#captureParentAttempt = args.captureParentAttempt;
    this.#resolutions = args.resolutions;
    this.#turnHooks = args.turnHooks;
  }

  static make<Input, Context extends BaseContext = BaseContext>(args: {
    readonly input: Input;
    readonly name: string;
    readonly now?: ClockNow;
    readonly seed?: Omit<Context, "name">;
    readonly config?: Partial<ExecutableConfig>;
    readonly turnHooks?: TurnHooks;
  }): Effect.Effect<Executable<Input, Context>, never, Scope.Scope> {
    return Effect.gen(function* () {
      const controller = new AbortController();
      let abortOnClose = true;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (abortOnClose && !controller.signal.aborted) {
            controller.abort("scope-closed");
          }
        })
      );
      const resolutions = yield* Ref.make(HashMap.empty<string, unknown>());
      return new Executable<Input, Context>({
        config: { ...defaultConfig, ...args.config },
        context: { ...(args.seed ?? {}), name: args.name } as Context,
        controller,
        disarmScopeAbort: () => {
          abortOnClose = false;
        },
        input: args.input,
        name: args.name,
        now: args.now ?? Date.now,
        path: [args.name],
        resolutions,
        turnHooks: { current: args.turnHooks },
      });
    });
  }

  /** @internal */
  disarmScopeAbort(): void {
    this.#disarmScopeAbort();
  }

  /** @internal */
  setTurnHooks(hooks: TurnHooks | undefined): void {
    this.#turnHooks.current = hooks;
  }

  /** @internal */
  shouldYield(): boolean {
    return this.#turnHooks.current?.shouldYield?.() ?? false;
  }

  /** @internal */
  notifyStepSettled(): Effect.Effect<void, Error> {
    const afterStep = this.#turnHooks.current?.afterStep;
    return afterStep === undefined ? Effect.void : afterStep(this.path);
  }

  /** @internal */
  detachParentAbort(): void {
    this.#detachParentAbort();
  }

  fork<NewI = unknown>(args: {
    name: string;
    input?: NewI;
    config?: Partial<ExecutableConfig>;
    pathSegment?: string;
    useAttemptSignal?: boolean;
  }): Executable<NewI, X> {
    const parentSignal =
      args.useAttemptSignal === true && this.#activeAttemptSignal !== undefined
        ? this.#activeAttemptSignal
        : this.#controller.signal;
    const { controller, detach } = createLinkedAbortController(parentSignal);
    return new Executable({
      captureParentAttempt: () => this.#activeAttemptChildren,
      config: { blocking: false, maxAttempts: 1, ...args.config },
      context: { ...this.context, name: args.name },
      controller,
      detachParentAbort: detach,
      disarmScopeAbort: this.#disarmScopeAbort,
      input: resolveInput(args.input, this.input as unknown as NewI),
      name: args.name,
      now: this.#now,
      path: [...this.path, args.pathSegment ?? args.name],
      resolutions: this.#resolutions,
      turnHooks: this.#turnHooks,
    });
  }

  get aborted(): boolean {
    return this.#controller.signal.aborted;
  }

  get reason(): unknown {
    return this.#controller.signal.reason as unknown;
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  abort(reason?: unknown): void {
    if (!this.#controller.signal.aborted) {
      this.#controller.abort(reason ?? "cancelled");
    }
  }

  onAbort(handler: (reason: unknown) => void): Unsubscribe {
    const { signal } = this.#controller;
    const safe = (reason: unknown): void => {
      try {
        handler(reason);
      } catch {
        // biome-ignore lint/complexity/noUselessReturn: End the best-effort operation on failure.
        return;
      }
    };
    if (signal.aborted) {
      queueMicrotask(() => {
        safe(signal.reason);
      });
      return () => undefined;
    }
    const onAbort = (): void => {
      safe(signal.reason);
    };
    signal.addEventListener("abort", onAbort);
    return () => {
      signal.removeEventListener("abort", onAbort);
    };
  }

  get interrupted(): Effect.Effect<never, "interrupted"> {
    const ctl = this.#controller;
    return Effect.callback<never, "interrupted">((resume) => {
      if (ctl.signal.aborted) {
        resume(Effect.fail("interrupted"));
        return;
      }
      const onAbort = () => {
        resume(Effect.fail("interrupted"));
      };
      ctl.signal.addEventListener("abort", onAbort);
      return Effect.sync(() => {
        ctl.signal.removeEventListener("abort", onAbort);
      });
    });
  }

  suspend<T>(args: SuspensionRequest, occurrence = 0): Effect.Effect<T, Error> {
    const ref = this.#resolutions;
    const readNow = this.#now;
    const originPath = [...this.path];
    const rawRequest = args.request ?? args.meta ?? null;
    if (!isJsonValue(rawRequest)) {
      return Effect.fail(
        new Error("Suspension request must be a finite, acyclic JSON value")
      );
    }
    const request = freezeJsonSnapshot(rawRequest);
    const kind = args.kind ?? "external";
    return Effect.gen(function* () {
      const key = yield* computeSuspensionKey({
        ...(args.bindRequest === undefined
          ? {}
          : { bindRequest: args.bindRequest }),
        ...(args.correlationId === undefined
          ? {}
          : { correlationId: args.correlationId }),
        kind,
        name: args.name,
        occurrence,
        request,
        stepPath: originPath,
      });
      const map = yield* Ref.get(ref);
      const exact = HashMap.get(map, key) as Option.Option<T>;
      if (Option.isSome(exact)) {
        return exact.value;
      }
      const suspension: SuspensionState = {
        ...(args.bindRequest === undefined
          ? {}
          : { bindRequest: args.bindRequest }),
        ...(args.correlationId === undefined
          ? {}
          : { correlationId: args.correlationId }),
        kind,
        ...(args.meta ? { meta: args.meta } : {}),
        name: args.name,
        occurrence,
        reason: args.reason,
        request,
        stepPath: originPath,
        suspendedAt: isoTimestamp(readNow),
      };
      return yield* Effect.fail(new SuspendSignal(suspension, originPath, key));
    });
  }

  /** @internal */
  resolveKey(key: string, value: unknown): Effect.Effect<void> {
    return Ref.update(this.#resolutions, HashMap.set(key, value));
  }

  resolve(name: string, value: unknown): Effect.Effect<string> {
    const key =
      parseSuspensionOccurrenceKey(name) === undefined
        ? suspensionOccurrenceKey(this.path, name, 0)
        : name;
    return this.resolveKey(key, value).pipe(Effect.as(key));
  }

  resolveOccurrence(
    stepPath: readonly string[],
    name: string,
    occurrence: number,
    value: unknown,
    correlationIdOrOptions?: string | SuspensionResolveOptions,
    options?: SuspensionResolveOptions
  ): Effect.Effect<string, Error> {
    const resolutions = this.#resolutions;
    return resolveOccurrenceIdentity(
      stepPath,
      name,
      occurrence,
      correlationIdOrOptions,
      options
    ).pipe(
      Effect.flatMap(computeSuspensionKey),
      Effect.flatMap((key) =>
        Ref.update(resolutions, HashMap.set(key, value)).pipe(Effect.as(key))
      )
    );
  }

  drive<O>(
    witness: Witness,
    step: Step<unknown, O>,
    opts?: DriveOptions<I>
  ): Effect.Effect<O | Bail<unknown>, Error> {
    const self = this;
    const stepMode = opts?.stepMode ?? false;
    const effectiveInput: unknown = resolveInput(opts?.input, self.input);
    const parentAttemptChildren = self.#captureParentAttempt?.();

    const isChildSettledOrHandled = (
      attemptChildren: ReadonlySet<string>,
      key: string,
      persistedChild: StepSnapshot | undefined,
      childInput: unknown
    ): boolean => {
      if (attemptChildren.has(key)) {
        return true;
      }
      if (persistedChild === undefined) {
        return false;
      }
      if (persistedChild.status === "complete") {
        if (!step.snapshot.canReplayComplete(key)) {
          return false;
        }
        return matchesInputDigest(
          persistedChild.inputDigest,
          digestStepInput(childInput)
        );
      }
      return (
        persistedChild.status === "skipped" ||
        persistedChild.status === "aborted"
      );
    };

    const drainChildren = (
      attemptChildren: ReadonlySet<string>
    ): Effect.Effect<void, Error> =>
      Effect.gen(function* () {
        for (const child of step.children) {
          const stateNow = yield* step.snapshot.current;
          const key = child.path.join(".");
          if (
            isChildSettledOrHandled(
              attemptChildren,
              key,
              getOwnEntry(stateNow.steps, key),
              child.input
            )
          ) {
            continue;
          }
          const runChild = child.executable.drive(
            { channels: child.channels, composer: child.composer },
            child,
            { stepMode: true }
          );
          const childResult = yield* runChild;
          if (isBail(childResult)) {
            return yield* Effect.fail(
              new StepBailError(child.name, childResult)
            );
          }
        }
      });

    const suspensionOccurrences = new Map<string, number>();

    const buildCtx = (
      attemptSignal: AbortSignal,
      attemptChildren: ReadonlySet<string>
    ): StepContext<unknown, O> => {
      const base = {
        ...step.context,
        ...(opts?.ctxExtension ?? {}),
        branch: (
          predicate: (input: unknown) => boolean | Promise<boolean>,
          ifTrue: Step,
          ifFalse: Step,
          input: unknown,
          name?: string
        ) =>
          (witness.composer ?? step.composer).branch(
            predicate,
            ifTrue,
            ifFalse,
            input,
            name
          ),
        children: step.children,
        emit: step.emit.bind(step),
        fork: step.fork.bind(step),
        invoke: (child: Step, input: unknown, as?: string) =>
          (witness.composer ?? step.composer).invoke(child, input, as),
        log: step.log.bind(step),
        parallel: (
          specs: Record<string, ParallelEntry>,
          nameOrOptions?: string | ParallelOptions
        ) => (witness.composer ?? step.composer).parallel(specs, nameOrOptions),
        path: step.path,
        race: (specs: Record<string, ParallelEntry>, name?: string) =>
          (witness.composer ?? step.composer).race(specs, name),
        resultOf: <T = unknown>(name: string): T | undefined => {
          const state = Effect.runSync(step.snapshot.current);
          for (const key of lookupKeys(step.path, name)) {
            if (Object.hasOwn(state.results, key)) {
              return state.results[key] as T;
            }
          }
          return undefined;
        },
        get results() {
          return Effect.runPromise(step.snapshot.currentResults);
        },
        sequence: (
          steps: readonly Step[],
          initialInput: unknown,
          name?: string
        ) =>
          (witness.composer ?? step.composer).sequence(
            steps,
            initialInput,
            name
          ),
        signal: attemptSignal,
        get state() {
          return Effect.runPromise(step.snapshot.current);
        },
        statusOf: (name: string) => {
          const state = Effect.runSync(step.snapshot.current);
          for (const key of lookupKeys(step.path, name)) {
            const rec = getOwnEntry(state.steps, key);
            if (rec) {
              return rec.status;
            }
          }
        },
        step,
        get steps() {
          return Effect.runPromise(step.snapshot.currentSteps);
        },
        suspend: <T>(args: SuspensionRequest) => {
          const occurrence = suspensionOccurrences.get(args.name) ?? 0;
          suspensionOccurrences.set(args.name, occurrence + 1);
          return runEffectPromise(self.suspend<T>(args, occurrence));
        },
        get workflow() {
          return Effect.runPromise(step.snapshot.currentWorkflow);
        },
        write: step.write.bind(step),
        ...(stepMode
          ? {
              next: () => runEffectPromise(drainChildren(attemptChildren)),
              pipe: <T>(source: ReadableStream<T> | AsyncIterable<T>) =>
                step.pipe(source),
            }
          : {}),
      };
      return base as unknown as StepContext<unknown, O>;
    };

    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This sequential execution state machine preserves pause, retry, cancellation, and lifecycle-event ordering in one Effect scope.
    return Effect.gen(function* () {
      const selfKey = self.path.join(".");
      const currentInputDigest = digestStepInput(effectiveInput);

      if (stepMode) {
        if (step.status === "skipped") {
          return undefined as O;
        }
        if (step.aborted || step.status === "aborted") {
          return undefined as O;
        }
        const persistedState = yield* step.snapshot.current;
        const persisted = getOwnEntry(persistedState.steps, selfKey);
        if (
          persisted?.status === "complete" &&
          step.snapshot.canReplayComplete(selfKey) &&
          matchesInputDigest(persisted.inputDigest, currentInputDigest)
        ) {
          parentAttemptChildren?.add(selfKey);
          return persisted.output as O;
        }
      } else {
        const seeded = witness.channels.snapshot.seededEntry(selfKey);
        if (
          seeded.found &&
          matchesInputDigest(seeded.inputDigest, currentInputDigest)
        ) {
          parentAttemptChildren?.add(selfKey);
          return seeded.output as O;
        }
      }

      const beforeStep = self.#turnHooks.current?.beforeStep;
      if (beforeStep !== undefined) {
        yield* beforeStep(self.path);
      }

      const attemptRef = yield* Ref.make(0);

      const policy = {
        retry: step.config.retry ?? self.config.retry,
        timeout: step.config.timeout ?? self.config.timeout,
      };

      let timeoutMs: number | null = null;
      let configError: Error | null = null;
      if (policy.timeout !== undefined) {
        try {
          timeoutMs = parseDuration(policy.timeout);
        } catch (e) {
          configError = e instanceof Error ? e : new Error(String(e));
        }
      }

      const recordFailure = (err: Error, attempt: number): void => {
        if (isControlSignal(err)) {
          return;
        }
        parentAttemptChildren?.add(selfKey);
        if (self.aborted) {
          return;
        }
        witness.channels.failed(
          self.path,
          self.name,
          attempt,
          errorToShape(err)
        );
      };

      const oneAttempt: Effect.Effect<O | Bail<unknown>, Error> = Effect.gen(
        function* () {
          if (stepMode) {
            yield* Effect.promise(() => step.waitIfPaused());
            step.beginAttempt();
          }
          (witness.composer ?? step.composer).beginAttempt();
          suspensionOccurrences.clear();
          const attemptChildren = new Set<string>();
          self.#activeAttemptChildren = attemptChildren;
          const attemptAbort = createLinkedAbortController(self.signal);
          self.#activeAttemptSignal = attemptAbort.controller.signal;
          const ctx = buildCtx(attemptAbort.controller.signal, attemptChildren);
          const attempt = yield* Ref.updateAndGet(attemptRef, (n) => n + 1);

          witness.channels.started(self.path, self.name, attempt);

          const baseExec: Effect.Effect<O | Bail<unknown>, Error> = configError
            ? Effect.fail(configError)
            : Effect.tryPromise({
                catch: (e) => (e instanceof Error ? e : new Error(String(e))),
                try: () =>
                  runBody<O>(
                    step.invoke.bind(step),
                    effectiveInput,
                    ctx,
                    attemptAbort.controller.signal,
                    step.name
                  ),
              });

          const withTimeout: Effect.Effect<O | Bail<unknown>, Error> =
            timeoutMs === null
              ? baseExec
              : baseExec.pipe(
                  Effect.timeoutOrElse({
                    duration: timeoutMs,
                    orElse: () => {
                      attemptAbort.controller.abort("timeout");
                      return Effect.fail(
                        new Error(
                          `Step "${step.name}" timed out after ${String(policy.timeout)}`
                        )
                      );
                    },
                  })
                );

          return yield* Effect.gen(function* () {
            const attemptResult = yield* withTimeout.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  attemptAbort.controller.abort("interrupted");
                })
              )
            );
            if (isBail(attemptResult) || self.aborted) {
              return attemptResult;
            }
            opts?.assertResult?.(attemptResult);
            yield* drainChildren(attemptChildren);
            return attemptResult;
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (
                  self.#activeAttemptSignal === attemptAbort.controller.signal
                ) {
                  self.#activeAttemptSignal = undefined;
                }
                attemptAbort.detach();
              })
            )
          );
        }
      );

      const startedAtMs = yield* Clock.currentTimeMillis;
      const schedule: Schedule.Schedule<unknown> | null =
        configError === null && policy.retry
          ? toSchedule(policy.retry, startedAtMs)
          : null;
      const withRetry: Effect.Effect<O | Bail<unknown>, Error> = schedule
        ? oneAttempt.pipe(
            Effect.retry({
              schedule,
              while: (error) =>
                !(
                  isControlSignal(error) ||
                  isNonSerializableValueError(error) ||
                  isStepBailError(error) ||
                  self.aborted
                ),
            })
          )
        : oneAttempt;

      const result = yield* withRetry.pipe(
        Effect.tapError((err) =>
          Effect.gen(function* () {
            const attempt = yield* Ref.get(attemptRef);
            if (isSuspendSignal(err)) {
              if (
                err.originPath.length === self.path.length &&
                err.originPath.every((p, i) => p === self.path[i])
              ) {
                witness.channels.suspended(
                  self.path,
                  self.name,
                  attempt,
                  err.suspension
                );
              }
              return;
            }
            recordFailure(err, attempt);
          })
        )
      );

      const finalAttempt = yield* Ref.get(attemptRef);
      if (isBail(result)) {
        parentAttemptChildren?.add(selfKey);
        witness.channels.bailed(
          self.path,
          self.name,
          finalAttempt,
          result.error
        );
        return result;
      }

      if (self.aborted) {
        return result;
      }

      if (stepMode) {
        step.progress = 100;
      }

      parentAttemptChildren?.add(selfKey);
      witness.channels.complete(
        self.path,
        self.name,
        finalAttempt,
        result,
        currentInputDigest
      );
      yield* self.notifyStepSettled();
      return result;
    });
  }
}
