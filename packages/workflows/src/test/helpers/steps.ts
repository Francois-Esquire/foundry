import type { Step } from "@foundry/workflows/step";

export const loose = <I, O>(step: Step<I, O>): Step => step as unknown as Step;

export const failure = (pending: Promise<unknown>): Promise<Error> =>
  pending.then(
    () => new Error("expected a failure"),
    (error: Error) => error
  );
