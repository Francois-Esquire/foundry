import { trackLockedDeclaration } from "~/authoring/runtime";
import type { AnyDefinition, LockedNode, StepRecord } from "~/lib/definitions";
import { isBoundDefinition } from "~/lib/definitions";
import { jsonSchemaOf } from "~/lib/definitions/schema";
import { isRecord } from "~/lib/shared/json-data";
import { parsedSlotValuesOf, rawPipelineInputOf } from "./pipeline-schema";
import {
  type PipelineStage,
  type PipelineTarget,
  unwrapTarget,
} from "./pipeline-types";

export function trackStageTargets(stages: readonly PipelineStage[]): void {
  for (const stage of stages) {
    if (stage.kind === "next") {
      trackLockedDeclaration(unwrapTarget(stage.target));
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

function takesPreviousResult(target: PipelineTarget): boolean {
  if (isBoundDefinition(target)) {
    return false;
  }
  const definition = unwrapTarget(target);
  return definition.kind === "step" && definition.input === undefined;
}

function valuesLaidOverPreviousResult(
  target: PipelineTarget
): Readonly<Record<string, unknown>> | undefined {
  const definition = unwrapTarget(target);
  return isBoundDefinition(target) &&
    target.binding.kind === "literal" &&
    definition.kind === "step" &&
    definition.input === undefined
    ? target.binding.values
    : undefined;
}

function resolveStaticTargetLiteral(
  target: PipelineTarget,
  workflowInput: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const definition = unwrapTarget(target);
  const laidOver = valuesLaidOverPreviousResult(target);
  if (laidOver !== undefined) {
    return { ...rawPipelineInputOf(workflowInput), ...laidOver };
  }
  if (isBoundDefinition(target) && target.binding.kind === "literal") {
    return {
      ...pickForDefinition(definition, workflowInput),
      ...target.binding.values,
    };
  }
  if (takesPreviousResult(target)) {
    return { ...rawPipelineInputOf(workflowInput) };
  }
  return pickForDefinition(definition, workflowInput);
}

async function resolveTargetLiteral(
  target: PipelineTarget,
  workflowInput: Readonly<Record<string, unknown>>,
  previous?: { readonly value: unknown }
): Promise<Record<string, unknown>> {
  const definition = unwrapTarget(target);
  if (previous !== undefined && takesPreviousResult(target)) {
    return previous.value as Record<string, unknown>;
  }
  const laidOver = valuesLaidOverPreviousResult(target);
  if (previous !== undefined && laidOver !== undefined) {
    if (!isRecord(previous.value)) {
      throw new Error(
        `step "${definition.name}": .with({ ... }) needs an object result from the previous stage`
      );
    }
    return { ...previous.value, ...laidOver };
  }
  const prevRecord =
    previous !== undefined && isRecord(previous.value)
      ? previous.value
      : undefined;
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
    mapInput: (_results, literal, stageInput) =>
      resolveTargetLiteral(target, literal, { value: stageInput }),
    mode: "series",
  };
}

function makeJoinStep(
  keys: readonly string[]
): StepRecord<Readonly<Record<string, unknown>>, unknown> {
  return {
    fn: (results) => {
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
  { readonly kind: "parallel-record" }
>;

function buildParallelStageNode(
  stage: ParallelStage,
  stageIndex: number,
  workflowInput: Readonly<Record<string, unknown>>,
  parsedSlots?: ReadonlyMap<string, Readonly<Record<string, unknown>>>
): {
  readonly children: readonly (readonly [string, LockedNode])[];
  readonly keys: readonly string[];
  readonly node: LockedNode;
} {
  const entries = Object.entries(stage.branches);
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
    node: {
      children,
      definition: makeJoinStep(keys),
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
  const { target } = stage;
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
    mapInput: (results, literal) =>
      resolveTargetLiteral(target, literal, { value: results.$prev }),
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
  const { target } = stage;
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
  return {
    children: prevParallel.children,
    definition,
    kind: "node",
    literal: workflowInput,
    mapInput: (results, literal) =>
      resolveTargetLiteral(target, literal, {
        value: Object.fromEntries(
          prevParallel.keys.map((key) => [key, results[key]])
        ),
      }),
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
  const entries = Object.entries(stage.branches);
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
    definition: makeJoinStep(keys),
    kind: "node",
    literal: {},
    mode: "staged-parallel",
    parsed: true,
  };
}

export function buildPipelineTree(
  stages: readonly PipelineStage[],
  workflowInput: Readonly<Record<string, unknown>>
): LockedNode {
  const parsedSlots = parsedSlotValuesOf(workflowInput);
  let current: LockedNode | undefined;
  let pendingParallel: ReturnType<typeof buildParallelStageNode> | undefined;

  for (const [stageIndex, stage] of stages.entries()) {
    if (stage.kind === "next") {
      const preparsed = parsedSlots?.get(String(stageIndex));
      if (pendingParallel === undefined) {
        current =
          current === undefined
            ? leafNodeFor(stage.target, workflowInput, preparsed)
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
}

function materializeStaticParallel(pending: PendingStaticParallel): LockedNode {
  return {
    children: pending.children,
    definition: makeJoinStep(pending.keys),
    kind: "node",
    literal: {},
    mode: "parallel",
  };
}

function staticChildrenOf(stage: ParallelStage): PendingStaticParallel {
  const entries = Object.entries(stage.branches);
  const children: (readonly [string, LockedNode])[] = entries.map(
    ([key, branch]) => [key, staticLeafFor(branch)]
  );
  return {
    children,
    keys: entries.map(([key]) => key),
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
      children: [
        [prevChildKey(nextParallel.keys), prev],
        ...nextParallel.children,
      ],
      definition: makeJoinStep(nextParallel.keys),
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
