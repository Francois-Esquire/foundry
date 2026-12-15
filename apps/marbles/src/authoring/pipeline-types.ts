import type { AnyDefinition, StepRecord } from "~/lib/definitions";

export type Empty = Record<string, never>;

export const BOUND_DEFINITION = Symbol.for("marbles.definition.bound");

export interface BoundDefinition<R = Empty, O = unknown> {
  readonly __input?: readonly [R];
  readonly __output?: O;
  readonly binding:
    | {
        readonly kind: "literal";
        readonly values: Readonly<Record<string, unknown>>;
      }
    | {
        readonly fn: (
          input: never
        ) =>
          | Readonly<Record<string, unknown>>
          | Promise<Readonly<Record<string, unknown>>>;
        readonly kind: "mapper";
      };
  readonly definition: AnyDefinition;
  readonly [BOUND_DEFINITION]: true;
}

export function isBoundDefinition(value: unknown): value is BoundDefinition {
  return (
    typeof value === "object" && value !== null && BOUND_DEFINITION in value
  );
}

export type PipelineTarget =
  | {
      readonly __output?: unknown;
      readonly __rawInput?: readonly [unknown];
      readonly kind: "step";
    }
  | {
      readonly __output?: unknown;
      readonly __rawInput?: readonly [unknown];
      readonly kind: "workflow";
    }
  | BoundDefinition<unknown, unknown>;

type IsEmptyInput<T> = [keyof T] extends [never]
  ? true
  : string extends keyof T
    ? [T[string]] extends [never]
      ? true
      : false
    : false;

type Simplify<T> = { [K in keyof T]: T[K] } & {};

type OptionalKeys<T> = {
  [K in keyof T]-?: Record<string, never> extends Pick<T, K> ? K : never;
}[keyof T];

type UnionToIntersection<U> = (
  U extends unknown
    ? (value: U) => void
    : never
) extends (value: infer I) => void
  ? I
  : never;

type TypesConflict<A, B> = [
  Exclude<A, undefined> & Exclude<B, undefined>,
] extends [never]
  ? true
  : Exclude<A, undefined> extends readonly (infer U)[]
    ? Exclude<B, undefined> extends readonly (infer V)[]
      ? [U & V] extends [never]
        ? true
        : false
      : true
    : Exclude<B, undefined> extends readonly unknown[]
      ? true
      : false;

type HasConflict<A, B> =
  IsEmptyInput<A> extends true
    ? never
    : IsEmptyInput<B> extends true
      ? never
      : {
          [K in keyof A & keyof B]: TypesConflict<A[K], B[K]> extends true
            ? K
            : never;
        }[keyof A & keyof B];

export type MergeInputs<A, B> =
  IsEmptyInput<A> extends true
    ? IsEmptyInput<B> extends true
      ? Empty
      : B
    : IsEmptyInput<B> extends true
      ? A
      : Simplify<
          {
            [K in keyof A as K extends keyof B ? never : K]: A[K];
          } & {
            [K in keyof B as K extends keyof A ? never : K]: B[K];
          } & {
            [K in keyof A & keyof B & OptionalKeys<A> & OptionalKeys<B>]?:
              | (Exclude<A[K], undefined> & Exclude<B[K], undefined>)
              | undefined;
          } & {
            [K in Exclude<
              keyof A & keyof B,
              OptionalKeys<A> & OptionalKeys<B>
            >]-?: Exclude<A[K], undefined> & Exclude<B[K], undefined>;
          }
        >;

export type RemainingInput<R, B> =
  IsEmptyInput<R> extends true
    ? Empty
    : Omit<R, keyof B> extends infer Rem
      ? IsEmptyInput<Rem> extends true
        ? Empty
        : Simplify<Rem>
      : Empty;

export type TargetInput<T> =
  T extends BoundDefinition<infer R, unknown>
    ? R
    : T extends { readonly __rawInput?: readonly [infer R] }
      ? unknown extends R
        ? Empty
        : R
      : Empty;

export type TargetOutput<T> =
  T extends BoundDefinition<unknown, infer O>
    ? O
    : T extends { readonly __output?: infer O }
      ? O
      : unknown;

export type TupleOutputs<B extends readonly PipelineTarget[]> = {
  -readonly [K in keyof B]: TargetOutput<B[K]>;
};

export type RecordOutputs<B extends Readonly<Record<string, PipelineTarget>>> =
  Simplify<{
    -readonly [K in keyof B]: TargetOutput<B[K]>;
  }>;

type PrevRecordKeys<PrevO> =
  IsEmptyInput<PrevO> extends true
    ? never
    : PrevO extends readonly unknown[]
      ? never
      : PrevO extends Readonly<Record<string, unknown>>
        ? string extends keyof PrevO
          ? never
          : keyof PrevO
        : never;

type OutputMismatch<PrevO, NextR> =
  IsEmptyInput<NextR> extends true
    ? never
    : {
        [K in keyof NextR & PrevRecordKeys<PrevO>]: PrevO[K] extends NextR[K]
          ? never
          : K;
      }[keyof NextR & PrevRecordKeys<PrevO>];

export type UnboundFromPrev<PrevO, NextR> =
  IsEmptyInput<NextR> extends true
    ? Empty
    : PrevRecordKeys<PrevO> extends never
      ? NextR
      : Omit<NextR, PrevRecordKeys<PrevO>> extends infer Rem
        ? IsEmptyInput<Rem> extends true
          ? Empty
          : Simplify<Rem>
        : Empty;

type NonEmptyArrayUnbound<
  Item extends PipelineTarget,
  PrevO,
> = Item extends unknown
  ? IsEmptyInput<UnboundFromPrev<PrevO, TargetInput<Item>>> extends true
    ? never
    : UnboundFromPrev<PrevO, TargetInput<Item>>
  : never;

export type TupleConflict<
  Acc,
  B extends readonly PipelineTarget[],
  PrevO = Empty,
> = B extends readonly []
  ? never
  : B extends readonly [
        infer Head extends PipelineTarget,
        ...infer Tail extends readonly PipelineTarget[],
      ]
    ? OutputMismatch<PrevO, TargetInput<Head>> extends never
      ? HasConflict<
          Acc,
          UnboundFromPrev<PrevO, TargetInput<Head>>
        > extends never
        ? TupleConflict<
            MergeInputs<Acc, UnboundFromPrev<PrevO, TargetInput<Head>>>,
            Tail,
            PrevO
          >
        : HasConflict<Acc, UnboundFromPrev<PrevO, TargetInput<Head>>>
      : OutputMismatch<PrevO, TargetInput<Head>>
    : B extends readonly (infer Item extends PipelineTarget)[]
      ?
          | OutputMismatch<PrevO, TargetInput<Item>>
          | HasConflict<Acc, UnboundFromPrev<PrevO, TargetInput<Item>>>
      : never;

export type TupleInputs<
  Acc,
  B extends readonly PipelineTarget[],
  PrevO = Empty,
> = B extends readonly []
  ? Acc
  : B extends readonly [
        infer Head extends PipelineTarget,
        ...infer Tail extends readonly PipelineTarget[],
      ]
    ? TupleInputs<
        MergeInputs<Acc, UnboundFromPrev<PrevO, TargetInput<Head>>>,
        Tail,
        PrevO
      >
    : B extends readonly (infer Item extends PipelineTarget)[]
      ? [NonEmptyArrayUnbound<Item, PrevO>] extends [never]
        ? Acc
        : MergeInputs<
            Acc,
            Simplify<UnionToIntersection<NonEmptyArrayUnbound<Item, PrevO>>>
          >
      : Acc;

export type RecordBranchConflict<
  Acc,
  B extends Readonly<Record<string, PipelineTarget>>,
  PrevO = Empty,
> =
  | {
      [K in keyof B]:
        | OutputMismatch<PrevO, TargetInput<B[K]>>
        | HasConflict<Acc, UnboundFromPrev<PrevO, TargetInput<B[K]>>>;
    }[keyof B]
  | {
      [K1 in keyof B]: {
        [K2 in keyof B]: HasConflict<
          UnboundFromPrev<PrevO, TargetInput<B[K1]>>,
          UnboundFromPrev<PrevO, TargetInput<B[K2]>>
        >;
      }[keyof B];
    }[keyof B];

type NonEmptyRecordUnbound<
  B extends Readonly<Record<string, PipelineTarget>>,
  PrevO,
> = {
  [K in keyof B]: IsEmptyInput<
    UnboundFromPrev<PrevO, TargetInput<B[K]>>
  > extends true
    ? never
    : UnboundFromPrev<PrevO, TargetInput<B[K]>>;
}[keyof B];

export type RecordInputs<
  Acc,
  B extends Readonly<Record<string, PipelineTarget>>,
  PrevO = Empty,
> = [NonEmptyRecordUnbound<B, PrevO>] extends [never]
  ? Acc
  : MergeInputs<
      Acc,
      Simplify<UnionToIntersection<NonEmptyRecordUnbound<B, PrevO>>>
    >;

export interface InputConflictError<K extends PropertyKey> {
  readonly __error: readonly ["Conflicting or incompatible input key", K];
}

export type NextConflict<Acc, PrevO, T extends PipelineTarget> =
  | OutputMismatch<PrevO, TargetInput<T>>
  | HasConflict<Acc, UnboundFromPrev<PrevO, TargetInput<T>>>;

export type SequenceConflict<
  Acc,
  PrevO,
  S extends readonly PipelineTarget[],
> = S extends readonly [
  infer Head extends PipelineTarget,
  ...infer Tail extends readonly PipelineTarget[],
]
  ? [NextConflict<Acc, PrevO, Head>] extends [never]
    ? SequenceConflict<
        MergeInputs<Acc, UnboundFromPrev<PrevO, TargetInput<Head>>>,
        TargetOutput<Head>,
        Tail
      >
    : NextConflict<Acc, PrevO, Head>
  : never;

export type SequenceInputs<
  Acc,
  PrevO,
  S extends readonly PipelineTarget[],
> = S extends readonly [
  infer Head extends PipelineTarget,
  ...infer Tail extends readonly PipelineTarget[],
]
  ? SequenceInputs<
      MergeInputs<Acc, UnboundFromPrev<PrevO, TargetInput<Head>>>,
      TargetOutput<Head>,
      Tail
    >
  : Acc;

export type SequenceOutput<
  PrevO,
  S extends readonly PipelineTarget[],
> = S extends readonly [
  ...(readonly PipelineTarget[]),
  infer Last extends PipelineTarget,
]
  ? TargetOutput<Last>
  : PrevO;

export type PipelineMapper = (
  results: unknown,
  input: Readonly<Record<string, unknown>>
) =>
  | Readonly<Record<string, unknown>>
  | Promise<Readonly<Record<string, unknown>>>;

export type PipelineStage =
  | {
      readonly kind: "do";
      readonly sourceText: string;
      readonly step: StepRecord<Readonly<Record<string, unknown>>, unknown>;
      readonly takesResults: boolean;
    }
  | {
      readonly kind: "next";
      readonly mapper?: PipelineMapper;
      readonly target: PipelineTarget;
    }
  | {
      readonly branches: readonly PipelineTarget[];
      readonly kind: "parallel-array";
    }
  | {
      readonly branches: Readonly<Record<string, PipelineTarget>>;
      readonly kind: "parallel-record";
    };

export function isPipelineTarget(value: unknown): value is PipelineTarget {
  if (isBoundDefinition(value)) {
    return true;
  }
  return (
    (typeof value === "function" ||
      (typeof value === "object" && value !== null)) &&
    "kind" in value &&
    (value.kind === "step" || value.kind === "workflow")
  );
}

export function unwrapTarget(target: PipelineTarget): AnyDefinition {
  return isBoundDefinition(target)
    ? target.definition
    : (target as AnyDefinition);
}
