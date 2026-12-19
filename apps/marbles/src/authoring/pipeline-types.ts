import type { AnyDefinition, BoundDefinition } from "~/lib/definitions";
import { isBoundDefinition, isDefinition } from "~/lib/definitions";

export type Empty = Record<string, never>;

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

type TargetInput<T> =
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

export type RecordOutputs<B extends Readonly<Record<string, PipelineTarget>>> =
  Simplify<{
    -readonly [K in keyof B]: TargetOutput<B[K]>;
  }>;

type BranchName<T> = T extends { readonly name: infer N extends string }
  ? N
  : string;

export type ArgumentRecord<B extends readonly PipelineTarget[]> = {
  readonly [K in keyof B & `${number}`]: B[K];
};

export type ArgumentOutputs<B extends readonly PipelineTarget[]> =
  string extends BranchName<B[number]>
    ? Record<string, TargetOutput<B[number]>>
    : Simplify<{
        [T in B[number] as BranchName<T>]: TargetOutput<T>;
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

type UnboundFromPrev<PrevO, NextR> =
  IsEmptyInput<NextR> extends true
    ? Empty
    : PrevRecordKeys<PrevO> extends never
      ? NextR
      : Omit<NextR, PrevRecordKeys<PrevO>> extends infer Rem
        ? IsEmptyInput<Rem> extends true
          ? Empty
          : Simplify<Rem>
        : Empty;

type TakesOwnInput<Given, First> = First extends true
  ? string extends keyof Given
    ? IsEmptyInput<Given>
    : false
  : false;

type BranchInput<PrevO, Given, First, T> =
  TakesOwnInput<Given, First> extends true
    ? UnboundFromPrev<PrevO, TargetInput<T>>
    : ChainedInput<PrevO, T>;

type BranchConflict<Acc, PrevO, Given, First, T extends PipelineTarget> =
  TakesOwnInput<Given, First> extends true
    ? NextConflict<Acc, PrevO, T>
    : ChainedConflict<Acc, PrevO, T, Given>;

export type FirstInput<Given, T> = BranchInput<Empty, Given, true, T>;

export type FirstConflict<
  Acc,
  Given,
  T extends PipelineTarget,
> = BranchConflict<Acc, Empty, Given, true, T>;

export type RecordBranchConflict<
  Acc,
  B extends Readonly<Record<string, PipelineTarget>>,
  PrevO = Empty,
  Given = PrevO,
  First = false,
> =
  | {
      [K in keyof B]: BranchConflict<Acc, PrevO, Given, First, B[K]>;
    }[keyof B]
  | {
      [K1 in keyof B]: {
        [K2 in keyof B]: HasConflict<
          BranchInput<PrevO, Given, First, B[K1]>,
          BranchInput<PrevO, Given, First, B[K2]>
        >;
      }[keyof B];
    }[keyof B];

type NonEmptyRecordUnbound<
  B extends Readonly<Record<string, PipelineTarget>>,
  PrevO,
  Given,
  First,
> = {
  [K in keyof B]: IsEmptyInput<
    BranchInput<PrevO, Given, First, B[K]>
  > extends true
    ? never
    : BranchInput<PrevO, Given, First, B[K]>;
}[keyof B];

export type RecordInputs<
  Acc,
  B extends Readonly<Record<string, PipelineTarget>>,
  PrevO = Empty,
  Given = PrevO,
  First = false,
> = [NonEmptyRecordUnbound<B, PrevO, Given, First>] extends [never]
  ? Acc
  : MergeInputs<
      Acc,
      Simplify<
        UnionToIntersection<NonEmptyRecordUnbound<B, PrevO, Given, First>>
      >
    >;

export interface InputConflictError<K extends PropertyKey> {
  readonly __error: readonly ["Conflicting or incompatible input key", K];
}

type NextConflict<Acc, PrevO, T extends PipelineTarget> =
  | OutputMismatch<PrevO, TargetInput<T>>
  | HasConflict<Acc, UnboundFromPrev<PrevO, TargetInput<T>>>;

type NeededFromPrevious<T> = T extends {
  readonly __rawInput?: readonly [infer P];
  readonly input?: undefined;
  readonly kind: "step";
}
  ? readonly [IsEmptyInput<P> extends true ? unknown : P]
  : T extends BoundDefinition<infer R, unknown>
    ? "input" extends keyof T
      ? readonly [IsEmptyInput<R> extends true ? object : R]
      : never
    : never;

export type ChainedInput<PrevO, T> = [NeededFromPrevious<T>] extends [never]
  ? UnboundFromPrev<PrevO, TargetInput<T>>
  : Empty;

export type ChainedConflict<
  Acc,
  PrevO,
  T extends PipelineTarget,
  Given = PrevO,
> = [NeededFromPrevious<T>] extends [never]
  ? NextConflict<Acc, PrevO, T>
  : unknown extends Given
    ? never
    : readonly [Given] extends NeededFromPrevious<T>
      ? never
      : "previous result";

export type PipelineStage =
  | {
      readonly kind: "next";
      readonly target: PipelineTarget;
    }
  | {
      readonly branches: Readonly<Record<string, PipelineTarget>>;
      readonly kind: "parallel-record";
    };

export function isPipelineTarget(value: unknown): value is PipelineTarget {
  return isBoundDefinition(value) || isDefinition(value);
}

export function unwrapTarget(target: PipelineTarget): AnyDefinition {
  return isBoundDefinition(target)
    ? target.definition
    : (target as AnyDefinition);
}
