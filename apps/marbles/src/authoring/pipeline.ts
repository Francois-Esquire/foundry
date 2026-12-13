import type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
} from "@standard-schema/spec";
import { trackLockedDeclaration } from "~/authoring/runtime";
import type {
  AnyDefinition,
  LockedNode,
  StepRecord,
  WorkflowRecord,
} from "~/lib/definitions";
import { inputKeysOf, jsonSchemaOf } from "~/lib/definitions/schema";
import { isRecord } from "~/lib/shared/json-data";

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
        readonly fn: (input: never) => Readonly<Record<string, unknown>>;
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

export type IsEmptyInput<T> = [keyof T] extends [never]
  ? true
  : string extends keyof T
    ? [T[string]] extends [never]
      ? true
      : false
    : false;

export type Simplify<T> = { [K in keyof T]: T[K] } & {};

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

export type HasConflict<A, B> =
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

export type OutputMismatch<PrevO, NextR> =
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

export type TupleConflict<
  Acc,
  B extends readonly PipelineTarget[],
  PrevO = Empty,
> = B extends readonly [
  infer Head extends PipelineTarget,
  ...infer Tail extends readonly PipelineTarget[],
]
  ? OutputMismatch<PrevO, TargetInput<Head>> extends never
    ? HasConflict<Acc, UnboundFromPrev<PrevO, TargetInput<Head>>> extends never
      ? TupleConflict<
          MergeInputs<Acc, UnboundFromPrev<PrevO, TargetInput<Head>>>,
          Tail,
          PrevO
        >
      : HasConflict<Acc, UnboundFromPrev<PrevO, TargetInput<Head>>>
    : OutputMismatch<PrevO, TargetInput<Head>>
  : never;

export type TupleInputs<
  Acc,
  B extends readonly PipelineTarget[],
  PrevO = Empty,
> = B extends readonly [
  infer Head extends PipelineTarget,
  ...infer Tail extends readonly PipelineTarget[],
]
  ? TupleInputs<
      MergeInputs<Acc, UnboundFromPrev<PrevO, TargetInput<Head>>>,
      Tail,
      PrevO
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

function unwrapTarget(target: PipelineTarget): AnyDefinition {
  return isBoundDefinition(target)
    ? target.definition
    : (target as AnyDefinition);
}

export function trackStageTargets(stages: readonly PipelineStage[]): void {
  for (const stage of stages) {
    if (stage.kind === "next") {
      trackLockedDeclaration(unwrapTarget(stage.target));
    } else if (stage.kind === "parallel-array") {
      for (const branch of stage.branches) {
        trackLockedDeclaration(unwrapTarget(branch));
      }
    } else {
      for (const branch of Object.values(stage.branches)) {
        trackLockedDeclaration(unwrapTarget(branch));
      }
    }
  }
}

function pickForDefinition(
  definition: AnyDefinition,
  source: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  if (definition.input === undefined) {
    return {};
  }
  const keys = inputKeysOf(definition.input);
  if (keys === undefined) {
    return { ...source };
  }
  const picked: Record<string, unknown> = {};
  for (const key of keys) {
    if (key in source) {
      picked[key] = source[key];
    }
  }
  return picked;
}

function resolveTargetLiteral(
  target: PipelineTarget,
  workflowInput: Readonly<Record<string, unknown>>,
  prevRecord?: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const definition = unwrapTarget(target);
  const available =
    prevRecord === undefined
      ? workflowInput
      : { ...workflowInput, ...prevRecord };
  if (isBoundDefinition(target)) {
    if (target.binding.kind === "literal") {
      return {
        ...pickForDefinition(definition, available),
        ...target.binding.values,
      };
    }
    const mapped = target.binding.fn(available as never);
    return {
      ...pickForDefinition(definition, available),
      ...mapped,
    };
  }
  return pickForDefinition(definition, available);
}

function leafNodeFor(
  target: PipelineTarget,
  workflowInput: Readonly<Record<string, unknown>>,
  prevRecord?: Readonly<Record<string, unknown>>
): LockedNode {
  return {
    children: [],
    definition: unwrapTarget(target),
    kind: "node",
    literal: resolveTargetLiteral(target, workflowInput, prevRecord),
    mode: "series",
  };
}

function makeJoinStep(
  kind: "array" | "record",
  keys: readonly string[]
): StepRecord<Readonly<Record<string, unknown>>, unknown> {
  return {
    fn: (results) => {
      if (kind === "array") {
        return keys.map((key) => results[key]);
      }
      const out: Record<string, unknown> = {};
      for (const key of keys) {
        out[key] = results[key];
      }
      return out;
    },
    kind: "step",
    name: kind === "array" ? "$parallel" : "$parallel",
  };
}

function buildParallelStageNode(
  stage: Extract<
    PipelineStage,
    { readonly kind: "parallel-array" | "parallel-record" }
  >,
  workflowInput: Readonly<Record<string, unknown>>,
  prevRecord?: Readonly<Record<string, unknown>>
): {
  readonly children: readonly (readonly [string, LockedNode])[];
  readonly kind: "array" | "record";
  readonly keys: readonly string[];
  readonly node: LockedNode;
} {
  if (stage.kind === "parallel-array") {
    const keys = stage.branches.map((_, index) => String(index));
    const children: (readonly [string, LockedNode])[] = stage.branches.map(
      (branch, index) => [
        String(index),
        leafNodeFor(branch, workflowInput, prevRecord),
      ]
    );
    return {
      children,
      keys,
      kind: "array",
      node: {
        children,
        definition: makeJoinStep("array", keys),
        kind: "node",
        literal: {},
        mode: "parallel",
        parsed: true,
      },
    };
  }
  const entries = Object.entries(stage.branches);
  const keys = entries.map(([key]) => key);
  const children: (readonly [string, LockedNode])[] = entries.map(
    ([key, branch]) => [key, leafNodeFor(branch, workflowInput, prevRecord)]
  );
  return {
    children,
    keys,
    kind: "record",
    node: {
      children,
      definition: makeJoinStep("record", keys),
      kind: "node",
      literal: {},
      mode: "parallel",
      parsed: true,
    },
  };
}

function buildNextAfterNode(
  prevNode: LockedNode,
  stage: Extract<PipelineStage, { readonly kind: "next" }>,
  workflowInput: Readonly<Record<string, unknown>>
): LockedNode {
  const definition = unwrapTarget(stage.target);
  const { mapper, target } = stage;
  if (mapper !== undefined) {
    return {
      children: [["$prev", prevNode]],
      definition,
      kind: "node",
      literal: workflowInput,
      mapInput: async (results, literal) => {
        const mapped = await mapper(results.$prev, literal);
        if (isBoundDefinition(target) && target.binding.kind === "literal") {
          return { ...mapped, ...target.binding.values };
        }
        return mapped;
      },
      mode: "series",
    };
  }
  return {
    children: [["$prev", prevNode]],
    definition,
    kind: "node",
    literal: workflowInput,
    mapInput: (results, literal) => {
      const prev = isRecord(results.$prev) ? results.$prev : undefined;
      return resolveTargetLiteral(target, literal, prev);
    },
    mode: "series",
  };
}

function buildFusedParallelNext(
  prevParallel: ReturnType<typeof buildParallelStageNode>,
  stage: Extract<PipelineStage, { readonly kind: "next" }>,
  workflowInput: Readonly<Record<string, unknown>>
): LockedNode {
  const definition = unwrapTarget(stage.target);
  const { mapper, target } = stage;
  if (mapper !== undefined) {
    return {
      children: prevParallel.children,
      definition,
      kind: "node",
      literal: workflowInput,
      mapInput: async (results, literal) => {
        const prevValue =
          prevParallel.kind === "array"
            ? prevParallel.keys.map((key) => results[key])
            : Object.fromEntries(
                prevParallel.keys.map((key) => [key, results[key]])
              );
        const mapped = await mapper(prevValue, literal);
        if (isBoundDefinition(target) && target.binding.kind === "literal") {
          return { ...mapped, ...target.binding.values };
        }
        return mapped;
      },
      mode: "parallel",
    };
  }
  if (prevParallel.kind === "record") {
    const branchKeySet = new Set(prevParallel.keys);
    const baseLiteral = resolveTargetLiteral(target, workflowInput);
    const filteredLiteral: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(baseLiteral)) {
      if (!branchKeySet.has(key)) {
        filteredLiteral[key] = value;
      }
    }
    if (isBoundDefinition(target) && target.binding.kind === "mapper") {
      return {
        children: prevParallel.children,
        definition,
        kind: "node",
        literal: workflowInput,
        mapInput: (results, literal) =>
          resolveTargetLiteral(target, literal, results),
        mode: "parallel",
      };
    }
    return {
      children: prevParallel.children,
      definition,
      kind: "node",
      literal: filteredLiteral,
      mode: "parallel",
    };
  }
  // Array parallel followed by .next(target) without mapper
  return {
    children: prevParallel.children,
    definition,
    kind: "node",
    literal: resolveTargetLiteral(target, workflowInput),
    mapInput: (_results, literal) => literal,
    mode: "parallel",
  };
}

function buildParallelAfterNode(
  prevNode: LockedNode,
  stage: Extract<
    PipelineStage,
    { readonly kind: "parallel-array" | "parallel-record" }
  >,
  workflowInput: Readonly<Record<string, unknown>>
): LockedNode {
  const nested: WorkflowRecord<Readonly<Record<string, unknown>>> = {
    kind: "workflow",
    name: "$stage",
    setup: (stageInput) => {
      const prev = isRecord(stageInput.$prev) ? stageInput.$prev : undefined;
      return buildParallelStageNode(stage, workflowInput, prev).node;
    },
  };
  return {
    children: [["$prev", prevNode]],
    definition: nested,
    kind: "node",
    literal: {},
    mode: "series",
    parsed: true,
  };
}

function buildFirstNextNode(
  stage: Extract<PipelineStage, { readonly kind: "next" }>,
  workflowInput: Readonly<Record<string, unknown>>
): LockedNode {
  if (stage.mapper === undefined) {
    return leafNodeFor(stage.target, workflowInput);
  }
  const definition = unwrapTarget(stage.target);
  const { mapper, target } = stage;
  return {
    children: [],
    definition,
    kind: "node",
    literal: workflowInput,
    mapInput: async (_results, literal) => {
      const mapped = await mapper({}, literal);
      if (isBoundDefinition(target) && target.binding.kind === "literal") {
        return { ...mapped, ...target.binding.values };
      }
      return mapped;
    },
    mode: "series",
  };
}

export function buildPipelineTree(
  stages: readonly PipelineStage[],
  workflowInput: Readonly<Record<string, unknown>>
): LockedNode {
  let current: LockedNode | undefined;
  let pendingParallel: ReturnType<typeof buildParallelStageNode> | undefined;

  for (const stage of stages) {
    if (stage.kind === "next") {
      if (pendingParallel === undefined) {
        current =
          current === undefined
            ? buildFirstNextNode(stage, workflowInput)
            : buildNextAfterNode(current, stage, workflowInput);
      } else {
        current = buildFusedParallelNext(pendingParallel, stage, workflowInput);
        pendingParallel = undefined;
      }
      continue;
    }
    if (current === undefined && pendingParallel === undefined) {
      pendingParallel = buildParallelStageNode(stage, workflowInput);
      continue;
    }
    const prev = pendingParallel
      ? pendingParallel.node
      : (current as LockedNode);
    pendingParallel = undefined;
    current = buildParallelAfterNode(prev, stage, workflowInput);
  }

  const root = pendingParallel?.node ?? current;
  if (root === undefined) {
    throw new Error("workflow pipeline has no stages");
  }
  return root;
}

function staticLiteralFor(
  target: PipelineTarget
): Readonly<Record<string, unknown>> {
  return isBoundDefinition(target) && target.binding.kind === "literal"
    ? target.binding.values
    : {};
}

function staticLeafFor(target: PipelineTarget): LockedNode {
  return {
    children: [],
    definition: unwrapTarget(target),
    kind: "node",
    literal: staticLiteralFor(target),
    mode: "series",
  };
}

interface PendingStaticParallel {
  readonly children: readonly (readonly [string, LockedNode])[];
  readonly keys: readonly string[];
  readonly kind: "array" | "record";
}

function materializeStaticParallel(pending: PendingStaticParallel): LockedNode {
  return {
    children: pending.children,
    definition: makeJoinStep(pending.kind, pending.keys),
    kind: "node",
    literal: {},
    mode: "parallel",
  };
}

function staticChildrenOf(
  stage: Extract<
    PipelineStage,
    { readonly kind: "parallel-array" | "parallel-record" }
  >
): PendingStaticParallel {
  const children: (readonly [string, LockedNode])[] =
    stage.kind === "parallel-array"
      ? stage.branches.map((branch, index) => [
          String(index),
          staticLeafFor(branch),
        ])
      : Object.entries(stage.branches).map(([key, branch]) => [
          key,
          staticLeafFor(branch),
        ]);
  return {
    children,
    keys: children.map(([key]) => key),
    kind: stage.kind === "parallel-array" ? "array" : "record",
  };
}

function appendStaticNext(
  current: LockedNode | undefined,
  pendingParallel: PendingStaticParallel | undefined,
  stage: Extract<PipelineStage, { readonly kind: "next" }>
): LockedNode {
  const definition = unwrapTarget(stage.target);
  const literal = staticLiteralFor(stage.target);
  if (pendingParallel !== undefined) {
    return {
      children: pendingParallel.children,
      definition,
      kind: "node",
      literal,
      mode: "parallel",
    };
  }
  return {
    children: current === undefined ? [] : [["$prev", current]],
    definition,
    kind: "node",
    literal,
    mode: "series",
  };
}

export function buildStaticPipelineTree(
  stages: readonly PipelineStage[]
): LockedNode {
  let current: LockedNode | undefined;
  let pendingParallel: PendingStaticParallel | undefined;

  for (const stage of stages) {
    if (stage.kind === "next") {
      current = appendStaticNext(current, pendingParallel, stage);
      pendingParallel = undefined;
      continue;
    }
    const nextParallel = staticChildrenOf(stage);
    if (current === undefined && pendingParallel === undefined) {
      pendingParallel = nextParallel;
      continue;
    }
    const prev = pendingParallel
      ? materializeStaticParallel(pendingParallel)
      : (current as LockedNode);
    pendingParallel = undefined;
    current = {
      children: [["$prev", prev], ...nextParallel.children],
      definition: makeJoinStep(nextParallel.kind, nextParallel.keys),
      kind: "node",
      literal: {},
      mode: "series",
    };
  }

  const root = pendingParallel
    ? materializeStaticParallel(pendingParallel)
    : current;
  if (root === undefined) {
    throw new Error("workflow pipeline has no stages");
  }
  return root;
}

interface UnboundSchemaSource {
  readonly allKeysUnbound: boolean;
  readonly keys: readonly string[];
  readonly properties: Readonly<Record<string, Record<string, unknown>>>;
  readonly requiredKeys: ReadonlySet<string>;
  readonly schema: StandardSchemaV1;
  readonly staticValues?: Readonly<Record<string, unknown>>;
}

function outputKeysOf(
  definition: AnyDefinition
): ReadonlySet<string> | undefined {
  if (definition.kind !== "step" || definition.output === undefined) {
    return undefined;
  }
  const keys = inputKeysOf(definition.output);
  return keys ? new Set(keys) : undefined;
}

function collectTargetSchemaSource(
  target: PipelineTarget,
  prevProducedKeys: ReadonlySet<string> | "unknown"
): UnboundSchemaSource | undefined {
  if (isBoundDefinition(target) && target.binding.kind === "mapper") {
    return undefined;
  }
  if (prevProducedKeys === "unknown") {
    return undefined;
  }
  const definition = unwrapTarget(target);
  if (definition.input === undefined) {
    return undefined;
  }
  const json = jsonSchemaOf(definition.input);
  if (!(json && json.type === "object" && isRecord(json.properties))) {
    return undefined;
  }
  const staticValues =
    isBoundDefinition(target) && target.binding.kind === "literal"
      ? target.binding.values
      : undefined;
  const staticKeys = new Set(staticValues ? Object.keys(staticValues) : []);
  const allKeys = Object.keys(json.properties);
  const unboundKeys = allKeys.filter(
    (key) => !(staticKeys.has(key) || prevProducedKeys.has(key))
  );
  if (unboundKeys.length === 0) {
    return undefined;
  }
  const requiredInSchema = new Set(
    Array.isArray(json.required)
      ? json.required.filter((item): item is string => typeof item === "string")
      : []
  );
  const properties: Record<string, Record<string, unknown>> = {};
  const requiredKeys = new Set<string>();
  for (const key of unboundKeys) {
    const prop = json.properties[key];
    if (isRecord(prop)) {
      properties[key] = prop;
    }
    if (requiredInSchema.has(key)) {
      requiredKeys.add(key);
    }
  }
  const boundOnlyByStatic = allKeys.every(
    (key) => !prevProducedKeys.has(key) || staticKeys.has(key)
  );
  return {
    allKeysUnbound: boundOnlyByStatic,
    keys: unboundKeys,
    properties,
    requiredKeys,
    schema: definition.input,
    ...(staticValues === undefined ? {} : { staticValues }),
  };
}

function matchesJsonPropertyType(
  value: unknown,
  property: Readonly<Record<string, unknown>>
): string | undefined {
  if (Array.isArray(property.enum) && !property.enum.includes(value)) {
    return `Expected one of ${property.enum.map((item) => JSON.stringify(item)).join(", ")}`;
  }
  switch (property.type) {
    case "string":
      return typeof value === "string" ? undefined : "Expected string";
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? undefined
        : "Expected number";
    case "integer":
      return typeof value === "number" && Number.isInteger(value)
        ? undefined
        : "Expected integer";
    case "boolean":
      return typeof value === "boolean" ? undefined : "Expected boolean";
    case "array":
      return Array.isArray(value) ? undefined : "Expected array";
    case "object":
      return isRecord(value) ? undefined : "Expected object";
    default:
      return undefined;
  }
}

function collectPipelineSchemaSources(
  stages: readonly PipelineStage[]
): UnboundSchemaSource[] {
  const sources: UnboundSchemaSource[] = [];
  let prevProduced: ReadonlySet<string> | "unknown" = new Set<string>();

  for (const stage of stages) {
    if (stage.kind === "next") {
      if (stage.mapper === undefined) {
        const source = collectTargetSchemaSource(stage.target, prevProduced);
        if (source !== undefined) {
          sources.push(source);
        }
      }
      prevProduced = outputKeysOf(unwrapTarget(stage.target)) ?? "unknown";
      continue;
    }
    const branches =
      stage.kind === "parallel-array"
        ? stage.branches
        : Object.values(stage.branches);
    for (const branch of branches) {
      const source = collectTargetSchemaSource(branch, prevProduced);
      if (source !== undefined) {
        sources.push(source);
      }
    }
    prevProduced =
      stage.kind === "parallel-record"
        ? new Set(Object.keys(stage.branches))
        : new Set<string>();
  }

  return sources;
}

function addExplicitProperties(
  explicitSchema: StandardSchemaV1 | undefined,
  properties: Record<string, unknown>,
  required: Set<string>
): void {
  const explicitJson =
    explicitSchema === undefined ? undefined : jsonSchemaOf(explicitSchema);
  if (
    !(
      explicitJson &&
      explicitJson.type === "object" &&
      isRecord(explicitJson.properties)
    )
  ) {
    return;
  }
  Object.assign(properties, explicitJson.properties);
  const req = Array.isArray(explicitJson.required) ? explicitJson.required : [];
  for (const key of req) {
    if (typeof key === "string") {
      required.add(key);
    }
  }
}

function mergeJsonSchemaProperties(
  explicitSchema: StandardSchemaV1 | undefined,
  sources: readonly UnboundSchemaSource[]
): {
  readonly properties: Record<string, unknown>;
  readonly required: Set<string>;
} {
  const properties: Record<string, unknown> = {};
  const required = new Set<string>();
  addExplicitProperties(explicitSchema, properties, required);

  for (const source of sources) {
    for (const key of source.keys) {
      if (!(key in properties) && key in source.properties) {
        properties[key] = source.properties[key];
      }
      if (source.requiredKeys.has(key)) {
        required.add(key);
      }
    }
  }

  return { properties, required };
}

function validatePartialSource(
  source: UnboundSchemaSource,
  merged: Readonly<Record<string, unknown>>
): StandardSchemaV1.Issue[] {
  const issues: StandardSchemaV1.Issue[] = [];
  for (const key of source.keys) {
    const item = merged[key];
    if (item === undefined) {
      if (source.requiredKeys.has(key)) {
        issues.push({ message: "Required", path: [key] });
      }
      continue;
    }
    const prop = source.properties[key];
    const problem =
      prop === undefined ? undefined : matchesJsonPropertyType(item, prop);
    if (problem !== undefined) {
      issues.push({ message: problem, path: [key] });
    }
  }
  return issues;
}

async function validateFullSource(
  source: UnboundSchemaSource,
  merged: Record<string, unknown>
): Promise<readonly StandardSchemaV1.Issue[]> {
  const candidate =
    source.staticValues === undefined
      ? merged
      : { ...merged, ...source.staticValues };
  const result = await source.schema["~standard"].validate(candidate);
  if (result.issues) {
    return result.issues;
  }
  if (isRecord(result.value)) {
    for (const key of source.keys) {
      if (key in result.value) {
        merged[key] = result.value[key];
      }
    }
  }
  return [];
}

async function validateCompositeInput(
  value: unknown,
  explicitSchema: StandardSchemaV1 | undefined,
  sources: readonly UnboundSchemaSource[]
): Promise<StandardSchemaV1.Result<Record<string, unknown>>> {
  if (!isRecord(value)) {
    return { issues: [{ message: "Expected object" }] };
  }
  const merged: Record<string, unknown> = { ...value };
  if (explicitSchema !== undefined) {
    const result = await explicitSchema["~standard"].validate(value);
    if (result.issues) {
      return { issues: result.issues };
    }
    if (isRecord(result.value)) {
      Object.assign(merged, result.value);
    }
  }
  const issues: StandardSchemaV1.Issue[] = [];
  for (const source of sources) {
    const nextIssues = source.allKeysUnbound
      ? await validateFullSource(source, merged)
      : validatePartialSource(source, merged);
    issues.push(...nextIssues);
  }
  return issues.length > 0 ? { issues } : { value: merged };
}

export function synthesizePipelineSchema(
  explicitSchema: StandardSchemaV1 | undefined,
  stages: readonly PipelineStage[]
): StandardSchemaV1 | undefined {
  const sources = collectPipelineSchemaSources(stages);
  if (sources.length === 0) {
    return explicitSchema;
  }

  const { properties, required } = mergeJsonSchemaProperties(
    explicitSchema,
    sources
  );

  const buildJsonSchema = (): Record<string, unknown> => ({
    additionalProperties: false,
    properties,
    ...(required.size > 0 ? { required: [...required] } : {}),
    type: "object",
  });

  const composite: StandardSchemaV1 & StandardJSONSchemaV1 = {
    "~standard": {
      jsonSchema: {
        input: () => buildJsonSchema(),
        output: () => buildJsonSchema(),
      },
      validate: (value: unknown) =>
        validateCompositeInput(value, explicitSchema, sources),
      vendor: "marbles",
      version: 1,
    },
  };

  return composite;
}
