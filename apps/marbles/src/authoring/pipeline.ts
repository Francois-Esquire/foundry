import { trackLockedDeclaration } from "~/authoring/runtime";
import type { AnyDefinition, LockedNode, StepRecord } from "~/lib/definitions";
import { jsonSchemaOf } from "~/lib/definitions/schema";
import { isRecord } from "~/lib/shared/json-data";
import { parsedSlotValuesOf, rawPipelineInputOf } from "./pipeline-schema";
import {
  isBoundDefinition,
  type PipelineStage,
  type PipelineTarget,
  unwrapTarget,
} from "./pipeline-types";

export function trackStageTargets(stages: readonly PipelineStage[]): void {
  for (const stage of stages) {
    if (stage.kind === "do") {
      continue;
    }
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
  const json = jsonSchemaOf(definition.input);
  if (!(json && json.type === "object" && isRecord(json.properties))) {
    return { ...source };
  }
  if (
    json.additionalProperties !== undefined &&
    json.additionalProperties !== false
  ) {
    return { ...source };
  }
  const picked: Record<string, unknown> = {};
  for (const key of Object.keys(json.properties)) {
    if (Object.hasOwn(source, key)) {
      picked[key] = source[key];
    }
  }
  return picked;
}

function resolveStaticTargetLiteral(
  target: PipelineTarget,
  workflowInput: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const definition = unwrapTarget(target);
  if (isBoundDefinition(target) && target.binding.kind === "literal") {
    return {
      ...pickForDefinition(definition, workflowInput),
      ...target.binding.values,
    };
  }
  return pickForDefinition(definition, workflowInput);
}

async function resolveTargetLiteral(
  target: PipelineTarget,
  workflowInput: Readonly<Record<string, unknown>>,
  prevRecord?: Readonly<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  const definition = unwrapTarget(target);
  const rawWorkflowInput = rawPipelineInputOf(workflowInput);
  const rawAvailable =
    prevRecord === undefined
      ? rawWorkflowInput
      : { ...rawWorkflowInput, ...prevRecord };
  if (isBoundDefinition(target)) {
    if (target.binding.kind === "literal") {
      return {
        ...pickForDefinition(definition, rawAvailable),
        ...target.binding.values,
      };
    }
    const mapperAvailable =
      prevRecord === undefined
        ? workflowInput
        : { ...workflowInput, ...prevRecord };
    const mapped = await target.binding.fn(mapperAvailable as never);
    return {
      ...pickForDefinition(definition, rawAvailable),
      ...mapped,
    };
  }
  return pickForDefinition(definition, rawAvailable);
}

async function applyTargetBinding(
  target: PipelineTarget,
  mapped: Readonly<Record<string, unknown>>,
  workflowInput: Readonly<Record<string, unknown>>
): Promise<Readonly<Record<string, unknown>>> {
  if (!isBoundDefinition(target)) {
    return mapped;
  }
  if (target.binding.kind === "literal") {
    return { ...mapped, ...target.binding.values };
  }
  const bound = await target.binding.fn({
    ...workflowInput,
    ...mapped,
  } as never);
  return { ...mapped, ...bound };
}

function leafNodeFor(
  target: PipelineTarget,
  workflowInput: Readonly<Record<string, unknown>>,
  preparsed?: Readonly<Record<string, unknown>>
): LockedNode {
  if (preparsed !== undefined) {
    return {
      children: [],
      definition: unwrapTarget(target),
      kind: "node",
      literal: preparsed,
      mapInput: (_results, literal) => literal,
      mode: "series",
      parsed: true,
    };
  }
  if (isBoundDefinition(target) && target.binding.kind === "mapper") {
    return {
      children: [],
      definition: unwrapTarget(target),
      kind: "node",
      literal: workflowInput,
      mapInput: (_results, literal) => resolveTargetLiteral(target, literal),
      mode: "series",
    };
  }
  return {
    children: [],
    definition: unwrapTarget(target),
    kind: "node",
    literal: resolveStaticTargetLiteral(target, workflowInput),
    mode: "series",
  };
}

function stagedLeafNodeFor(
  target: PipelineTarget,
  workflowInput: Readonly<Record<string, unknown>>,
  preparsed?: Readonly<Record<string, unknown>>
): LockedNode {
  if (preparsed !== undefined) {
    return {
      children: [],
      definition: unwrapTarget(target),
      kind: "node",
      literal: preparsed,
      mapInput: (_results, literal) => literal,
      mode: "series",
      parsed: true,
    };
  }
  return {
    children: [],
    definition: unwrapTarget(target),
    kind: "node",
    literal: workflowInput,
    mapInput: (_results, literal, stageInput) => {
      const prev = isRecord(stageInput) ? stageInput : undefined;
      return resolveTargetLiteral(target, literal, prev);
    },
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
    name: "$parallel",
  };
}

type ParallelStage = Extract<
  PipelineStage,
  { readonly kind: "parallel-array" | "parallel-record" }
>;

function parallelEntriesOf(
  stage: ParallelStage
): readonly (readonly [string, PipelineTarget])[] {
  return stage.kind === "parallel-array"
    ? stage.branches.map((branch, index) => [String(index), branch] as const)
    : Object.entries(stage.branches);
}

function buildParallelStageNode(
  stage: ParallelStage,
  stageIndex: number,
  workflowInput: Readonly<Record<string, unknown>>,
  parsedSlots?: ReadonlyMap<string, Readonly<Record<string, unknown>>>
): {
  readonly children: readonly (readonly [string, LockedNode])[];
  readonly kind: "array" | "record";
  readonly keys: readonly string[];
  readonly node: LockedNode;
} {
  const kind = stage.kind === "parallel-array" ? "array" : "record";
  const entries = parallelEntriesOf(stage);
  const keys = entries.map(([key]) => key);
  const children: (readonly [string, LockedNode])[] = entries.map(
    ([key, branch]) => [
      key,
      leafNodeFor(
        branch,
        workflowInput,
        parsedSlots?.get(`${String(stageIndex)}:${key}`)
      ),
    ]
  );
  return {
    children,
    keys,
    kind,
    node: {
      children,
      definition: makeJoinStep(kind, keys),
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
  workflowInput: Readonly<Record<string, unknown>>,
  preparsed?: Readonly<Record<string, unknown>>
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
        return applyTargetBinding(target, mapped, literal);
      },
      mode: "series",
    };
  }
  if (preparsed !== undefined) {
    return {
      children: [["$prev", prevNode]],
      definition,
      kind: "node",
      literal: preparsed,
      mapInput: (_results, literal) => literal,
      mode: "series",
      parsed: true,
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
  workflowInput: Readonly<Record<string, unknown>>,
  preparsed?: Readonly<Record<string, unknown>>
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
        return applyTargetBinding(target, mapped, literal);
      },
      mode: "parallel",
    };
  }
  if (preparsed !== undefined) {
    return {
      children: prevParallel.children,
      definition,
      kind: "node",
      literal: preparsed,
      mapInput: (_results, literal) => literal,
      mode: "parallel",
      parsed: true,
    };
  }
  if (prevParallel.kind === "record") {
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
    literal: workflowInput,
    mapInput: (_results, literal) => resolveTargetLiteral(target, literal),
    mode: "parallel",
  };
}

function prevChildKey(branchKeys: readonly string[]): string {
  const taken = new Set(branchKeys);
  let key = "$prev";
  let suffix = 1;
  while (taken.has(key)) {
    key = `$prev_${String(suffix)}`;
    suffix += 1;
  }
  return key;
}

function buildParallelAfterNode(
  prevNode: LockedNode,
  stage: ParallelStage,
  stageIndex: number,
  workflowInput: Readonly<Record<string, unknown>>,
  parsedSlots?: ReadonlyMap<string, Readonly<Record<string, unknown>>>
): LockedNode {
  const kind = stage.kind === "parallel-array" ? "array" : "record";
  const entries = parallelEntriesOf(stage);
  const keys = entries.map(([key]) => key);
  const branchChildren: (readonly [string, LockedNode])[] = entries.map(
    ([key, branch]) => [
      key,
      stagedLeafNodeFor(
        branch,
        workflowInput,
        parsedSlots?.get(`${String(stageIndex)}:${key}`)
      ),
    ]
  );
  return {
    children: [[prevChildKey(keys), prevNode], ...branchChildren],
    definition: makeJoinStep(kind, keys),
    kind: "node",
    literal: {},
    mode: "staged-parallel",
    parsed: true,
  };
}

function buildFirstNextNode(
  stage: Extract<PipelineStage, { readonly kind: "next" }>,
  workflowInput: Readonly<Record<string, unknown>>,
  preparsed?: Readonly<Record<string, unknown>>
): LockedNode {
  if (stage.mapper === undefined) {
    return leafNodeFor(stage.target, workflowInput, preparsed);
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
      return applyTargetBinding(target, mapped, literal);
    },
    mode: "series",
  };
}

function buildFirstDoNode(
  stage: Extract<PipelineStage, { readonly kind: "do" }>,
  workflowInput: Readonly<Record<string, unknown>>
): LockedNode {
  return {
    children: [],
    definition: stage.step,
    kind: "node",
    literal: workflowInput,
    mode: "series",
    parsed: true,
  };
}

function buildDoAfterNode(
  prevNode: LockedNode,
  stage: Extract<PipelineStage, { readonly kind: "do" }>,
  workflowInput: Readonly<Record<string, unknown>>
): LockedNode {
  return {
    children: [["$prev", prevNode]],
    definition: stage.step,
    kind: "node",
    literal: workflowInput,
    mapInput: (results, literal) => ({
      __input: literal,
      __results: results.$prev,
    }),
    mode: "series",
    parsed: true,
  };
}

function buildFusedParallelDo(
  prevParallel: ReturnType<typeof buildParallelStageNode>,
  stage: Extract<PipelineStage, { readonly kind: "do" }>,
  workflowInput: Readonly<Record<string, unknown>>
): LockedNode {
  return {
    children: prevParallel.children,
    definition: stage.step,
    kind: "node",
    literal: workflowInput,
    mapInput: (results, literal) => {
      const prevValue =
        prevParallel.kind === "array"
          ? prevParallel.keys.map((key) => results[key])
          : Object.fromEntries(
              prevParallel.keys.map((key) => [key, results[key]])
            );
      return { __input: literal, __results: prevValue };
    },
    mode: "parallel",
    parsed: true,
  };
}

function appendDoStage(
  current: LockedNode | undefined,
  pendingParallel: ReturnType<typeof buildParallelStageNode> | undefined,
  stage: Extract<PipelineStage, { readonly kind: "do" }>,
  workflowInput: Readonly<Record<string, unknown>>
): LockedNode {
  if (pendingParallel !== undefined) {
    return buildFusedParallelDo(pendingParallel, stage, workflowInput);
  }
  return current === undefined
    ? buildFirstDoNode(stage, workflowInput)
    : buildDoAfterNode(current, stage, workflowInput);
}

export function buildPipelineTree(
  stages: readonly PipelineStage[],
  workflowInput: Readonly<Record<string, unknown>>
): LockedNode {
  const parsedSlots = parsedSlotValuesOf(workflowInput);
  let current: LockedNode | undefined;
  let pendingParallel: ReturnType<typeof buildParallelStageNode> | undefined;

  for (const [stageIndex, stage] of stages.entries()) {
    if (stage.kind === "do") {
      current = appendDoStage(current, pendingParallel, stage, workflowInput);
      pendingParallel = undefined;
      continue;
    }
    if (stage.kind === "next") {
      const preparsed = parsedSlots?.get(String(stageIndex));
      if (pendingParallel === undefined) {
        current =
          current === undefined
            ? buildFirstNextNode(stage, workflowInput, preparsed)
            : buildNextAfterNode(current, stage, workflowInput, preparsed);
      } else {
        current = buildFusedParallelNext(
          pendingParallel,
          stage,
          workflowInput,
          preparsed
        );
        pendingParallel = undefined;
      }
      continue;
    }
    if (current === undefined && pendingParallel === undefined) {
      pendingParallel = buildParallelStageNode(
        stage,
        stageIndex,
        workflowInput,
        parsedSlots
      );
      continue;
    }
    const prev = pendingParallel
      ? pendingParallel.node
      : (current as LockedNode);
    pendingParallel = undefined;
    current = buildParallelAfterNode(
      prev,
      stage,
      stageIndex,
      workflowInput,
      parsedSlots
    );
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

function staticChildrenOf(stage: ParallelStage): PendingStaticParallel {
  const entries = parallelEntriesOf(stage);
  const children: (readonly [string, LockedNode])[] = entries.map(
    ([key, branch]) => [key, staticLeafFor(branch)]
  );
  return {
    children,
    keys: entries.map(([key]) => key),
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

function appendStaticDo(
  current: LockedNode | undefined,
  pendingParallel: PendingStaticParallel | undefined,
  stage: Extract<PipelineStage, { readonly kind: "do" }>
): LockedNode {
  if (pendingParallel !== undefined) {
    return {
      children: pendingParallel.children,
      definition: stage.step,
      kind: "node",
      literal: {},
      mode: "parallel",
    };
  }
  return {
    children: current === undefined ? [] : [["$prev", current]],
    definition: stage.step,
    kind: "node",
    literal: {},
    mode: "series",
  };
}

export function buildStaticPipelineTree(
  stages: readonly PipelineStage[]
): LockedNode {
  let current: LockedNode | undefined;
  let pendingParallel: PendingStaticParallel | undefined;

  for (const stage of stages) {
    if (stage.kind === "do") {
      current = appendStaticDo(current, pendingParallel, stage);
      pendingParallel = undefined;
      continue;
    }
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
      children: [
        [prevChildKey(nextParallel.keys), prev],
        ...nextParallel.children,
      ],
      definition: makeJoinStep(nextParallel.kind, nextParallel.keys),
      kind: "node",
      literal: {},
      mode: "staged-parallel",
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
