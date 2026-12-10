import { Deferred, Effect, Result } from "effect";
import {
  isControlSignal,
  isTurnYieldSignal,
  TurnYieldSignal,
} from "../control-signals";
import { errorToShape, runEffectPromise } from "../effect-interop";
import type { Step } from "../step";
import type { Bail } from "../types";
import { isBail, StepBailError } from "../types";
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
    const childExec =
      inputAndConfig.length > 0
        ? this.executable.fork({ config, input, name })
        : this.executable.fork({ config, name });
    return new Composer({
      executable: childExec,
      name,
      path: [...this.path, name],
      scope: this.scope,
    });
  }

  mount(attempt = 1): this {
    this.scope.channels.started(this.path, this.name, attempt);
    return this;
  }

  complete(value: unknown, attempt = 1): void {
    this.scope.channels.complete(this.path, this.name, attempt, value);
  }

  fail(error: Error, attempt = 1): void {
    this.scope.channels.failed(
      this.path,
      this.name,
      attempt,
      errorToShape(error)
    );
  }

  #invoke<CI, CO>(
    step: Step<CI, CO>,
    input: CI,
    as?: string
  ): Effect.Effect<CO | Bail<unknown>, Error> {
    const child = this.fork(as ?? step.name, input);
    return child.executable.drive(child.#witness(), step as Step<unknown, CO>);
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
    return this.#wrap(name, (wrapper) =>
      this.#runParallelEntries<Specs>(
        wrapper,
        Object.entries(specs),
        concurrency
      )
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
      const child = wrapper.fork(key, spec.input);
      const seeded = wrapper.scope.channels.snapshot.hasSeeded(
        child.path.join(".")
      );
      if (!seeded && wrapper.executable.shouldYield()) {
        yieldSignal = new TurnYieldSignal(child.path);
        return Effect.succeed(false);
      }
      nextIndex += 1;
      return Effect.flatMap(
        Effect.result(child.executable.drive(child.#witness(), spec.step)),
        (res) => {
          if (Result.isFailure(res)) {
            if (isTurnYieldSignal(res.failure)) {
              yieldSignal ??= res.failure;
              return Effect.succeed(false);
            }
            return Effect.fail(res.failure);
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
    return this.#wrap(name, (wrapper) =>
      Effect.gen(function* () {
        const entries = Object.entries(specs) as [
          keyof Specs & string,
          ParallelEntry,
        ][];
        const controlFailure = yield* Deferred.make<never, Error>();
        const arms = entries.map(([k, spec]) => {
          const child = wrapper.fork(k, spec.input);
          return child.executable.drive(child.#witness(), spec.step).pipe(
            Effect.tapError((error) =>
              isControlSignal(error)
                ? Deferred.fail(controlFailure, error).pipe(Effect.asVoid)
                : Effect.void
            ),
            Effect.map((value) => ({ value, winner: k }) as RaceOut<Specs>)
          );
        });
        const [first, ...rest] = arms;
        if (!first) {
          return yield* Effect.fail(new Error(`race "${name}" empty`));
        }
        const raced = rest.reduce((acc, next) => Effect.race(acc, next), first);
        return yield* Effect.raceFirst(raced, Deferred.await(controlFailure));
      })
    );
  }

  #branch<CO>(
    predicate: (input: unknown) => boolean | Promise<boolean>,
    ifTrue: Step<unknown, CO>,
    ifFalse: Step<unknown, CO>,
    input: unknown,
    name = "branch"
  ): Effect.Effect<CO | Bail<unknown>, Error> {
    return this.#wrap(name, (wrapper) =>
      Effect.gen(function* () {
        const cond = yield* Effect.promise(() =>
          Promise.resolve(predicate(input))
        );
        const armKey = cond ? "ifTrue" : "ifFalse";
        const arm = cond ? ifTrue : ifFalse;
        const child = wrapper.fork(armKey, input);
        return yield* child.executable.drive(child.#witness(), arm);
      })
    );
  }

  #sequence<O>(
    steps: readonly Step[],
    initialInput: unknown,
    name = "sequence"
  ): Effect.Effect<O, Error> {
    return this.#wrap(name, (wrapper) =>
      Effect.gen(function* () {
        let value: unknown = initialInput;
        for (const step of steps) {
          const child = wrapper.fork(step.name, value);
          const result = yield* child.executable.drive(child.#witness(), step);
          if (isBail(result)) {
            return yield* Effect.fail(
              new Error(
                `Sequence "${name}" bailed at "${step.name}": ${JSON.stringify(
                  result.error
                )}`
              )
            );
          }
          value = result;
        }
        return value as O;
      })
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
    body: (wrapper: Composer<S>) => Effect.Effect<A, Error>
  ): Effect.Effect<A, Error> {
    const wrapper = this.fork(name);
    return Effect.gen(function* () {
      const seeded = wrapper.scope.channels.snapshot.consumeSeeded(
        wrapper.path.join(".")
      );
      if (seeded.found) {
        return seeded.output as A;
      }
      wrapper.mount();
      return yield* body(wrapper).pipe(
        Effect.tap((value) =>
          Effect.sync(() => {
            wrapper.complete(value);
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
    });
  }
}
