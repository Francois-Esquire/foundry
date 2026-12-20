import type {
  Empty,
  MergeInputs,
  RemainingInput,
} from "~/authoring/pipeline-types";
import { captureScope, ownRun, type Scope } from "~/authoring/runtime";
import type {
  AnyDefinition,
  BoundDefinition,
  StepRecord,
  WorkflowRecord,
} from "~/lib/definitions";
import { BOUND_DEFINITION } from "~/lib/definitions";

export interface EnqueueOptions {
  readonly key?: string;
}

export interface Enqueued<O> {
  readonly id: string;
  readonly result: Promise<O>;
}

export interface Runnable<R, O> {
  readonly __output?: O;
  readonly __rawInput?: readonly [R];
  readonly kind: "step" | "workflow";
}

const DECLARED_SCOPE = Symbol.for("marbles.definition.declaredScope.v1");

export function declaredScopeOf(definition: AnyDefinition): Scope | undefined {
  return Reflect.get(definition, DECLARED_SCOPE) as Scope | undefined;
}

export interface Bindable<R, O> {
  with<const B extends Partial<R>>(
    this: { readonly input?: undefined; readonly kind: "step" },
    input: B & { readonly [K in keyof B]: K extends keyof R ? R[K] : never }
  ): BoundDefinition<RemainingInput<R, B>, O> & { readonly input?: undefined };
  with<const B extends Partial<R>>(
    input: B & { readonly [K in keyof B]: K extends keyof R ? R[K] : never }
  ): BoundDefinition<RemainingInput<R, B>, O>;
  with<
    WIn extends Readonly<Record<string, unknown>> = Empty,
    B extends Partial<R> = R,
  >(
    mapper: (
      input: WIn
    ) =>
      | (B & { readonly [K in keyof B]: K extends keyof R ? R[K] : never })
      | Promise<
          B & { readonly [K in keyof B]: K extends keyof R ? R[K] : never }
        >
  ): BoundDefinition<MergeInputs<WIn, RemainingInput<R, B>>, O>;
}

export interface StepDefinition<I = Record<string, never>, O = unknown, R = I>
  extends StepRecord<I, O>,
    Bindable<R, O>,
    PromiseLike<O> {
  readonly __rawInput?: readonly [R];
}

export interface WorkflowDefinition<
  I = Record<string, never>,
  O = unknown,
  R = I,
> extends WorkflowRecord<I, O>,
    Bindable<R, O> {
  readonly __rawInput?: readonly [R];
}

export function lockable<D extends AnyDefinition>(
  fields: Omit<D, keyof Bindable<never, unknown> | "__rawInput" | "then">
): D {
  const definition = {
    ...fields,
    name: (fields as { name?: string }).name,
    with: (
      inputOrMapper:
        | Readonly<Record<string, unknown>>
        | ((
            input: never
          ) =>
            | Readonly<Record<string, unknown>>
            | Promise<Readonly<Record<string, unknown>>>)
    ): BoundDefinition => ({
      [BOUND_DEFINITION]: true,
      binding:
        typeof inputOrMapper === "function"
          ? { fn: inputOrMapper, kind: "mapper" }
          : { kind: "literal", values: inputOrMapper },
      definition,
    }),
  } as unknown as D;
  if (definition.kind === "step") {
    // biome-ignore lint/suspicious/noThenProperty: awaiting a step inside a run runs it
    Object.defineProperty(definition, "then", {
      configurable: true,
      get: () => {
        const running = ownRun();
        running?.onAwaitStep?.();
        return running === undefined
          ? undefined
          : (
              settled?: (output: unknown) => unknown,
              failed?: (reason: unknown) => unknown
            ) => running.run(definition, {}).then(settled, failed);
      },
    });
  }
  Object.defineProperty(definition, DECLARED_SCOPE, { value: captureScope() });
  return definition;
}
