import { Deferred, Effect, Result } from "effect";
import {
  isControlSignal,
  isTurnYieldSignal,
  TurnYieldSignal,
} from "../control-signals";
import { errorToShape, runEffectPromise } from "../effect-interop";
import { getOwnEntry } from "../own-entry";
import type { Step } from "../step";
import {
  digestStepInput,
  matchesInputDigest,
  UNHASHABLE_INPUT_DIGEST,
} from "../suspension-key";
import type { Bail } from "../types";
import { isBail, isStepBailError, StepBailError } from "../types";
import type { Channels } from "./channels";
import type { Executable, ExecutableConfig, Witness } from "./executable";

export interface BaseScope {
  readonly channels: Channels;
}

export interface ParallelEntry<I = unknown, O = unknown> {
  readonly input: I;
  readonly step: Step<I, O>;
}

export interface ParallelOptions {
  readonly concurrency?: number | "unbounded";
  readonly name?: string;
}

function digestParallelEntries(
  entries: readonly [string, ParallelEntry][]
): string {
  const digests: Record<string, string> = {};
  for (const [key, spec] of entries) {
    const digest = digestStepInput(spec.input);
    if (digest === UNHASHABLE_INPUT_DIGEST) {
      return UNHASHABLE_INPUT_DIGEST;
    }
    digests[key] = digest;
  }
  return digestStepInput(digests);
}

function resolveParallelOptions(nameOrOptions?: string | ParallelOptions): {
  readonly concurrency: number | "unbounded";
  readonly name: string;
} {
  if (typeof nameOrOptions === "string") {
    return { concurrency: "unbounded", name: nameOrOptions };
  }
  const name = nameOrOptions?.name ?? "parallel";
  const concurrency = nameOrOptions?.concurrency ?? "unbounded";
  if (
    typeof concurrency === "number" &&
    (!Number.isInteger(concurrency) || concurrency < 1)
  ) {
    throw new RangeError(
      `parallel concurrency must be a positive integer or "unbounded", got ${String(concurrency)}`
    );
  }
  return { concurrency, name };
}

export type ParallelOut<Specs extends Record<string, ParallelEntry>> = {
  [K in keyof Specs]: Specs[K] extends ParallelEntry<unknown, infer O>
    ? O
    : never;
};

export type RaceOut<Specs extends Record<string, ParallelEntry>> = {
  [K in keyof Specs]: Specs[K] extends ParallelEntry<unknown, infer O>
    ? { winner: K; value: O }
    : never;
}[keyof Specs];

export class Composer<S extends BaseScope = BaseScope> {
  readonly name: string;
  readonly path: readonly string[];
  readonly scope: S;
  readonly executable: Executable;
  readonly #staticSegments = new Set<string>();
  #attemptSegments: Set<string> | undefined;

  protected constructor(args: {
    name: string;
    scope: S;
    path: readonly string[];
    executable: Executable;
  }) {
    this.name = args.name;
    this.scope = args.scope;
    this.path = args.path;
    this.executable = args.executable;
  }

  /** @internal */
  beginAttempt(): void {
    this.#attemptSegments = new Set();
  }

  #allocateSegment(name: string): string {
    const used = (candidate: string): boolean =>
      this.#staticSegments.has(candidate) ||
      (this.#attemptSegments?.has(candidate) ?? false);
    let segment = name;
    if (used(segment)) {
      let index = 1;
      while (used(`${name}#${index}`)) {
        index += 1;
      }
      segment = `${name}#${index}`;
    }
    if (this.#attemptSegments === undefined) {
      this.#staticSegments.add(segment);
    } else {
      this.#attemptSegments.add(segment);
    }
    return segment;
  }

  static root<ScopeType extends BaseScope>(
    scope: ScopeType,
    executable: Executable
  ): Composer<ScopeType> {
    return new Composer({
      executable,
      name: executable.name,
      path: executable.path,
      scope,
    });
  }

  fork(
    name: string,
    input?: unknown,
    config?: Partial<ExecutableConfig>
  ): Composer<S>;
  fork(
    name: string,
    ...inputAndConfig:
      | []
      | [input: unknown]
      | [input: unknown, config?: Partial<ExecutableConfig>]
  ): Composer<S> {
    const [input, config] = inputAndConfig;
    return this.#forkChild(
      name,
      inputAndConfig.length > 0,
      input,
      config,
      false
    );
  }

  #forkAttemptChild(
    name: string,
    hasInput: boolean,
    input?: unknown
  ): Composer<S> {
    return this.#forkChild(name, hasInput, input, undefined, true);
  }

  #forkChild(
    name: string,
    hasInput: boolean,
    input: unknown,
    config: Partial<ExecutableConfig> | undefined,
    useAttemptSignal: boolean
  ): Composer<S> {
    const pathSegment = this.#allocateSegment(name);
    const childExec = hasInput
      ? this.executable.fork({
          config,
          input,
          name,
          pathSegment,
          useAttemptSignal,
        })
      : this.executable.fork({ config, name, pathSegment, useAttemptSignal });
    return new Composer({
      executable: childExec,
      name,
      path: childExec.path,
      scope: this.scope,
    });
  }

  mount(attempt = 1): this {
    this.scope.channels.started(this.path, this.name, attempt);
    return this;
  }

  complete(value: unknown, attempt = 1, inputDigest?: string): void {
    this.scope.channels.complete(
      this.path,
      this.name,
      attempt,
      value,
      inputDigest
    );
  }

  fail(error: Error, attempt = 1): void {
    this.scope.channels.failed(
      this.path,
      this.name,
      attempt,
      errorToShape(error)
    );
  }

  #driveChild<CI, CO>(
    child: Composer<S>,
    step: Step<CI, CO>,
    abortReason = "interrupted"
  ): Effect.Effect<CO | Bail<unknown>, Error> {
    return child.executable
      .drive(child.#witness(), step as Step<unknown, CO>)
      .pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            this.#abortChild(child, abortReason);
          })
        ),
        Effect.ensuring(
          Effect.sync(() => {
            child.executable.detachParentAbort();
          })
        )
      );
  }

  #abortChild(child: Composer<S>, reason: string): void {
    if (child.executable.aborted) {
      return;
    }
    const state = Effect.runSync(child.scope.channels.snapshot.current);
    const status = getOwnEntry(state.steps, child.path.join("."))?.status;
    if (
      status !== "complete" &&
      status !== "failed" &&
      status !== "skipped" &&
      status !== "aborted"
    ) {
      child.scope.channels.aborted(child.path, child.name, 1, reason);
    }
    child.executable.abort(reason);
  }

  #invoke<CI, CO>(
    step: Step<CI, CO>,
    input: CI,
    as?: string
  ): Effect.Effect<CO | Bail<unknown>, Error> {
    const child = this.#forkAttemptChild(as ?? step.name, true, input);
    return this.#driveChild(child, step);
  }

  #parallel<Specs extends Record<string, ParallelEntry>>(
    specs: Specs,
    nameOrOptions?: string | ParallelOptions
  ): Effect.Effect<ParallelOut<Specs>, Error> {
    let resolved: ReturnType<typeof resolveParallelOptions>;
    try {
      resolved = resolveParallelOptions(nameOrOptions);
    } catch (error) {
      return Effect.fail(
        error instanceof Error ? error : new Error(String(error))
      );
    }
    const { concurrency, name } = resolved;
    const entries = Object.entries(specs);
    return this.#wrap(
      name,
      (wrapper) =>
        this.#runParallelEntries<Specs>(wrapper, entries, concurrency),
      digestParallelEntries(entries)
    );
  }

  #runParallelEntries<Specs extends Record<string, ParallelEntry>>(
    wrapper: Composer<S>,
    entries: readonly [string, ParallelEntry][],
    concurrency: number | "unbounded"
  ): Effect.Effect<ParallelOut<Specs>, Error> {
    if (entries.length === 0) {
      return Effect.succeed({} as ParallelOut<Specs>);
    }
    const workerCount =
      concurrency === "unbounded"
        ? entries.length
        : Math.min(concurrency, entries.length);
    const outputs = new Array<[string, unknown]>(entries.length);
    let nextIndex = 0;
    let yieldSignal: TurnYieldSignal | undefined;

    const runNext = (): Effect.Effect<boolean, Error> => {
      if (yieldSignal !== undefined || nextIndex >= entries.length) {
        return Effect.succeed(false);
      }
      const index = nextIndex;
      const entry = entries[index];
      if (entry === undefined) {
        return Effect.succeed(false);
      }
      const [key, spec] = entry;
      const child = wrapper.#forkAttemptChild(key, true, spec.input);
      const seeded = wrapper.scope.channels.snapshot.hasSeeded(
        child.path.join(".")
      );
      if (!seeded && wrapper.executable.shouldYield()) {
        child.executable.detachParentAbort();
        yieldSignal = new TurnYieldSignal(child.path);
        return Effect.succeed(false);
      }
      nextIndex += 1;
      return Effect.flatMap(
        Effect.result(this.#driveChild(child, spec.step, "parallel-aborted")),
        (res) => {
          if (Result.isFailure(res)) {
            if (isTurnYieldSignal(res.failure)) {
              yieldSignal ??= res.failure;
              return Effect.succeed(false);
            }
            return Effect.fail(res.failure);
          }
          if (isBail(res.success)) {
            return Effect.fail(new StepBailError(spec.step.name, res.success));
          }
          outputs[index] = [key, res.success];
          return Effect.succeed(true);
        }
      );
    };

    const worker = Effect.gen(function* () {
      let active = true;
      while (active) {
        active = yield* runNext();
      }
    });

    return Effect.gen(function* () {
      yield* Effect.all(
        Array.from({ length: workerCount }, () => worker),
        { concurrency: "unbounded" }
      );
      if (yieldSignal !== undefined) {
        return yield* Effect.fail(yieldSignal);
      }
      return Object.fromEntries(outputs) as ParallelOut<Specs>;
    });
  }

  #race<Specs extends Record<string, ParallelEntry>>(
    specs: Specs,
    name = "race"
  ): Effect.Effect<RaceOut<Specs>, Error> {
    const self = this;
    const entries = Object.entries(specs) as [
      keyof Specs & string,
      ParallelEntry,
    ][];
    return this.#wrap(
      name,
      (wrapper) =>
        Effect.gen(function* () {
          const controlFailure = yield* Deferred.make<never, Error>();
          const arms = entries.map(([k, spec]) => {
            const child = wrapper.#forkAttemptChild(k, true, spec.input);
            return self.#driveChild(child, spec.step, "race-lost").pipe(
              Effect.flatMap((value) =>
                isBail(value)
                  ? Effect.fail(new StepBailError(spec.step.name, value))
                  : Effect.succeed({ value, winner: k } as RaceOut<Specs>)
              ),
              Effect.tapError((error) =>
                isControlSignal(error) || isStepBailError(error)
                  ? Deferred.fail(controlFailure, error).pipe(Effect.asVoid)
                  : Effect.void
              )
            );
          });
          const [first, ...rest] = arms;
          if (!first) {
            return yield* Effect.fail(new Error(`race "${name}" empty`));
          }
          const raced = rest.reduce(
            (acc, next) => Effect.race(acc, next),
            first
          );
          return yield* Effect.raceFirst(raced, Deferred.await(controlFailure));
        }),
      digestParallelEntries(entries)
    );
  }

  #branch<CO>(
    predicate: (input: unknown) => boolean | Promise<boolean>,
    ifTrue: Step<unknown, CO>,
    ifFalse: Step<unknown, CO>,
    input: unknown,
    name = "branch"
  ): Effect.Effect<CO | Bail<unknown>, Error> {
    const self = this;
    return this.#wrap(
      name,
      (wrapper) =>
        Effect.gen(function* () {
          const cond = yield* Effect.promise(() =>
            Promise.resolve(predicate(input))
          );
          const armKey = cond ? "ifTrue" : "ifFalse";
          const arm = cond ? ifTrue : ifFalse;
          const child = wrapper.#forkAttemptChild(armKey, true, input);
          return yield* self.#driveChild(child, arm);
        }),
      digestStepInput(input)
    );
  }

  #sequence<O>(
    steps: readonly Step[],
    initialInput: unknown,
    name = "sequence"
  ): Effect.Effect<O, Error> {
    const self = this;
    return this.#wrap(
      name,
      (wrapper) =>
        Effect.gen(function* () {
          let value: unknown = initialInput;
          for (const step of steps) {
            const child = wrapper.#forkAttemptChild(step.name, true, value);
            const result = yield* self.#driveChild(child, step);
            if (isBail(result)) {
              return yield* Effect.fail(
                new StepBailError(
                  step.name,
                  result,
                  `Sequence "${name}" bailed at "${step.name}": ${JSON.stringify(
                    result.error
                  )}`
                )
              );
            }
            value = result;
          }
          return value as O;
        }),
      digestStepInput(initialInput)
    );
  }

  invoke<CI, CO>(step: Step<CI, CO>, input: CI, as?: string): Promise<CO> {
    return runEffectPromise(
      this.#invoke<CI, CO>(step, input, as).pipe(
        Effect.flatMap((result) =>
          isBail(result)
            ? Effect.fail(new StepBailError(step.name, result))
            : Effect.succeed(result)
        )
      )
    );
  }

  parallel<Specs extends Record<string, ParallelEntry>>(
    specs: Specs,
    nameOrOptions?: string | ParallelOptions
  ): Promise<ParallelOut<Specs>> {
    return runEffectPromise(this.#parallel<Specs>(specs, nameOrOptions));
  }

  race<Specs extends Record<string, ParallelEntry>>(
    specs: Specs,
    name = "race"
  ): Promise<RaceOut<Specs>> {
    return runEffectPromise(this.#race<Specs>(specs, name));
  }

  branch<CO>(
    predicate: (input: unknown) => boolean | Promise<boolean>,
    ifTrue: Step<unknown, CO>,
    ifFalse: Step<unknown, CO>,
    input: unknown,
    name = "branch"
  ): Promise<CO> {
    return runEffectPromise(
      this.#branch<CO>(predicate, ifTrue, ifFalse, input, name).pipe(
        Effect.flatMap((result) =>
          isBail(result)
            ? Effect.fail(new StepBailError(name, result))
            : Effect.succeed(result)
        )
      )
    );
  }

  sequence<O>(
    steps: readonly Step[],
    initialInput: unknown,
    name = "sequence"
  ): Promise<O> {
    return runEffectPromise(this.#sequence<O>(steps, initialInput, name));
  }

  #witness(): Witness {
    return { channels: this.scope.channels, composer: this };
  }

  #wrap<A>(
    name: string,
    body: (wrapper: Composer<S>) => Effect.Effect<A, Error>,
    inputDigest: string
  ): Effect.Effect<A, Error> {
    const wrapper = this.#forkAttemptChild(name, false);
    return Effect.gen(function* () {
      const seeded = wrapper.scope.channels.snapshot.seededEntry(
        wrapper.path.join(".")
      );
      if (seeded.found && matchesInputDigest(seeded.inputDigest, inputDigest)) {
        return seeded.output as A;
      }
      wrapper.mount();
      return yield* body(wrapper).pipe(
        Effect.tap((value) =>
          Effect.sync(() => {
            wrapper.complete(value, 1, inputDigest);
          }).pipe(Effect.andThen(wrapper.executable.notifyStepSettled()))
        ),
        Effect.tapError((err) =>
          Effect.sync(() => {
            if (isControlSignal(err)) {
              return;
            }
            wrapper.fail(err);
          })
        )
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          wrapper.executable.detachParentAbort();
        })
      )
    );
  }
}
