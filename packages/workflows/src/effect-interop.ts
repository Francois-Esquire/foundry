import { Cause, Effect, Exit, Option, Result } from "effect";

export function resolveInput<T>(input: T | undefined, bound: T): T {
  if (input === undefined) {
    return bound;
  }
  return input;
}

export function runEffectPromise<A>(
  effect: Effect.Effect<A, Error>
): Promise<A> {
  return Effect.runPromiseExit(effect).then((exit) => {
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    const failure = Cause.findErrorOption(exit.cause);
    if (Option.isSome(failure)) {
      throw failure.value;
    }
    const defect = Cause.findDefect(exit.cause);
    if (Result.isSuccess(defect)) {
      const d: unknown = defect.success;
      if (
        typeof d === "object" &&
        d !== null &&
        "_tag" in d &&
        d._tag === "UnknownError" &&
        "cause" in d &&
        d.cause instanceof Error
      ) {
        throw d.cause;
      }
      throw d instanceof Error ? d : new Error(String(d));
    }
    throw new Error(Cause.pretty(exit.cause));
  });
}

export function errorToShape(err: unknown): {
  name: string;
  message: string;
  stack?: string;
} {
  if (err instanceof Error) {
    return {
      message: err.message,
      name: err.name,
      ...(err.stack ? { stack: err.stack } : {}),
    };
  }
  return { message: String(err), name: "Error" };
}
