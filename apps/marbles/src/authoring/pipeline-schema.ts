import type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
} from "@standard-schema/spec";
import type { AnyDefinition } from "~/lib/definitions";
import { inputKeysOf, jsonSchemaOf } from "~/lib/definitions/schema";
import { isRecord } from "~/lib/shared/json-data";
import {
  isBoundDefinition,
  type PipelineStage,
  type PipelineTarget,
  unwrapTarget,
} from "./pipeline-types";

interface UnboundSchemaSource {
  readonly allKeysUnbound: boolean;
  readonly allowsAdditional: boolean;
  readonly canPreparse: boolean;
  readonly keys: readonly string[];
  readonly properties: Readonly<Record<string, Record<string, unknown>>>;
  readonly requiredKeys: ReadonlySet<string>;
  readonly schema: StandardSchemaV1;
  readonly slot: string;
  readonly staticValues?: Readonly<Record<string, unknown>>;
}

const PARSED_SLOT_VALUES = new WeakMap<
  Readonly<Record<string, unknown>>,
  ReadonlyMap<string, Readonly<Record<string, unknown>>>
>();

const RAW_PIPELINE_INPUT = new WeakMap<
  Readonly<Record<string, unknown>>,
  Readonly<Record<string, unknown>>
>();

export function parsedSlotValuesOf(
  workflowInput: Readonly<Record<string, unknown>>
): ReadonlyMap<string, Readonly<Record<string, unknown>>> | undefined {
  return PARSED_SLOT_VALUES.get(workflowInput);
}

export function rawPipelineInputOf(
  workflowInput: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
  return RAW_PIPELINE_INPUT.get(workflowInput) ?? workflowInput;
}

function outputSchemaInfoOf(definition: AnyDefinition):
  | {
      readonly closed: boolean;
      readonly keys: ReadonlySet<string>;
    }
  | undefined {
  if (definition.kind !== "step" || definition.output === undefined) {
    return undefined;
  }
  const json = jsonSchemaOf(definition.output, "output");
  if (!(json && json.type === "object" && isRecord(json.properties))) {
    return undefined;
  }
  const forbidsAdditional = json.additionalProperties === false;
  const allowsAdditional =
    json.additionalProperties !== undefined && !forbidsAdditional;
  if (allowsAdditional) {
    return undefined;
  }
  return {
    closed: forbidsAdditional,
    keys: new Set(Object.keys(json.properties)),
  };
}

function pickKeys(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[]
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of keys) {
    if (Object.hasOwn(record, key)) {
      picked[key] = record[key];
    }
  }
  return picked;
}

function extractUnboundProperties(
  json: Readonly<Record<string, unknown>>,
  jsonProperties: Readonly<Record<string, unknown>>,
  unboundKeys: readonly string[],
  includeRequired: boolean
): {
  readonly properties: Record<string, Record<string, unknown>>;
  readonly requiredKeys: ReadonlySet<string>;
} {
  const requiredInSchema = new Set(
    Array.isArray(json.required)
      ? json.required.filter((item): item is string => typeof item === "string")
      : []
  );
  const properties: Record<string, Record<string, unknown>> = {};
  const requiredKeys = new Set<string>();
  for (const key of unboundKeys) {
    const prop = jsonProperties[key];
    if (isRecord(prop)) {
      properties[key] = prop;
    }
    if (includeRequired && requiredInSchema.has(key)) {
      requiredKeys.add(key);
    }
  }
  return { properties, requiredKeys };
}

function collectTargetSchemaSource(
  target: PipelineTarget,
  prevProducedKeys: ReadonlySet<string> | "unknown",
  prevClosed: boolean,
  slot: string
): {
  readonly allowAdditional: boolean;
  readonly forbidsAdditional: boolean;
  readonly source?: UnboundSchemaSource;
} {
  if (isBoundDefinition(target) && target.binding.kind === "mapper") {
    return { allowAdditional: true, forbidsAdditional: false };
  }
  const definition = unwrapTarget(target);
  if (definition.input === undefined) {
    return { allowAdditional: false, forbidsAdditional: false };
  }
  const json = jsonSchemaOf(definition.input);
  if (!(json && json.type === "object" && isRecord(json.properties))) {
    return { allowAdditional: true, forbidsAdditional: false };
  }
  const forbidsAdditional = json.additionalProperties === false;
  const targetAllowsAdditional =
    json.additionalProperties !== undefined && !forbidsAdditional;
  const staticValues =
    isBoundDefinition(target) && target.binding.kind === "literal"
      ? target.binding.values
      : undefined;
  const staticKeys = new Set(staticValues ? Object.keys(staticValues) : []);
  const allKeys = Object.keys(json.properties);
  const prevKnown =
    prevProducedKeys === "unknown" ? undefined : prevProducedKeys;
  const unboundKeys = allKeys.filter(
    (key) => !(staticKeys.has(key) || (prevKnown?.has(key) ?? false))
  );
  if (unboundKeys.length === 0) {
    return { allowAdditional: targetAllowsAdditional, forbidsAdditional };
  }
  const { properties, requiredKeys } = extractUnboundProperties(
    json,
    json.properties,
    unboundKeys,
    prevKnown !== undefined
  );
  const allKeysUnbound =
    prevKnown !== undefined &&
    allKeys.every((key) => !prevKnown.has(key) || staticKeys.has(key));
  const canPreparse =
    prevClosed &&
    allKeysUnbound &&
    !(targetAllowsAdditional && (prevKnown?.size ?? 0) > 0);
  return {
    allowAdditional: targetAllowsAdditional,
    forbidsAdditional,
    source: {
      allKeysUnbound,
      allowsAdditional: targetAllowsAdditional,
      canPreparse,
      keys: unboundKeys,
      properties,
      requiredKeys,
      schema: definition.input,
      slot,
      ...(staticValues === undefined ? {} : { staticValues }),
    },
  };
}

function matchesJsonType(value: unknown, type: string): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    default:
      return true;
  }
}

function schemaVariantsOf(
  property: Readonly<Record<string, unknown>>
): readonly unknown[] | undefined {
  if (Array.isArray(property.anyOf)) {
    return property.anyOf;
  }
  if (Array.isArray(property.oneOf)) {
    return property.oneOf;
  }
  return undefined;
}

function matchesJsonPropertyType(
  value: unknown,
  property: Readonly<Record<string, unknown>>
): string | undefined {
  if (Object.hasOwn(property, "const") && !Object.is(value, property.const)) {
    return `Expected ${JSON.stringify(property.const)}`;
  }
  if (Array.isArray(property.enum) && !property.enum.includes(value)) {
    return `Expected one of ${property.enum.map((item) => JSON.stringify(item)).join(", ")}`;
  }
  if (Array.isArray(property.type)) {
    const types = property.type.filter(
      (item): item is string => typeof item === "string"
    );
    if (
      types.length > 0 &&
      !types.some((type) => matchesJsonType(value, type))
    ) {
      return `Expected ${types.join(" or ")}`;
    }
  } else if (
    typeof property.type === "string" &&
    !matchesJsonType(value, property.type)
  ) {
    return `Expected ${property.type}`;
  }
  const variants = schemaVariantsOf(property);
  if (variants !== undefined) {
    const records = variants.filter(isRecord);
    if (
      records.length > 0 &&
      !records.some(
        (variant) => matchesJsonPropertyType(value, variant) === undefined
      )
    ) {
      return "Invalid value";
    }
  }
  return undefined;
}

function collectPipelineSchemaSources(stages: readonly PipelineStage[]): {
  readonly allowAdditional: boolean;
  readonly forbidsAdditional: boolean;
  readonly sources: UnboundSchemaSource[];
} {
  const sources: UnboundSchemaSource[] = [];
  let prevProduced: ReadonlySet<string> | "unknown" = new Set<string>();
  let prevClosed = true;
  let allowAdditional = false;
  let forbidsAdditional = false;

  for (const [stageIndex, stage] of stages.entries()) {
    if (stage.kind === "do") {
      prevProduced = "unknown";
      prevClosed = false;
      continue;
    }
    if (stage.kind === "next") {
      if (stage.mapper === undefined) {
        const collected = collectTargetSchemaSource(
          stage.target,
          prevProduced,
          prevClosed,
          String(stageIndex)
        );
        allowAdditional ||= collected.allowAdditional;
        forbidsAdditional ||= collected.forbidsAdditional;
        if (collected.source !== undefined) {
          sources.push(collected.source);
        }
      } else {
        allowAdditional = true;
      }
      const nextOutput = outputSchemaInfoOf(unwrapTarget(stage.target));
      prevProduced = nextOutput?.keys ?? "unknown";
      prevClosed = nextOutput?.closed ?? false;
      continue;
    }
    const entries: readonly (readonly [string, PipelineTarget])[] =
      stage.kind === "parallel-array"
        ? stage.branches.map((branch, index) => [String(index), branch])
        : Object.entries(stage.branches);
    for (const [key, branch] of entries) {
      const collected = collectTargetSchemaSource(
        branch,
        prevProduced,
        prevClosed,
        `${String(stageIndex)}:${key}`
      );
      allowAdditional ||= collected.allowAdditional;
      forbidsAdditional ||= collected.forbidsAdditional;
      if (collected.source !== undefined) {
        sources.push(collected.source);
      }
    }
    prevProduced =
      stage.kind === "parallel-record"
        ? new Set(Object.keys(stage.branches))
        : new Set<string>();
    prevClosed = true;
  }

  return { allowAdditional, forbidsAdditional, sources };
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
      if (
        !Object.hasOwn(properties, key) &&
        Object.hasOwn(source.properties, key)
      ) {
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
  base: Readonly<Record<string, unknown>>,
  merged: Record<string, unknown>
): StandardSchemaV1.Issue[] {
  const issues: StandardSchemaV1.Issue[] = [];
  for (const key of source.keys) {
    const item = base[key];
    const prop = source.properties[key];
    if (item === undefined) {
      if (prop !== undefined && Object.hasOwn(prop, "default")) {
        if (merged[key] === undefined) {
          merged[key] = structuredClone(prop.default);
        }
        continue;
      }
      if (source.requiredKeys.has(key)) {
        issues.push({ message: "Required", path: [key] });
      }
      continue;
    }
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
  base: Readonly<Record<string, unknown>>
): Promise<{
  readonly issues: readonly StandardSchemaV1.Issue[];
  readonly value?: Readonly<Record<string, unknown>>;
}> {
  const projected = source.allowsAdditional
    ? { ...base }
    : pickKeys(base, source.keys);
  const candidate =
    source.staticValues === undefined
      ? projected
      : { ...projected, ...source.staticValues };
  const result = await source.schema["~standard"].validate(candidate);
  if (result.issues) {
    return { issues: result.issues };
  }
  return {
    issues: [],
    ...(isRecord(result.value) ? { value: result.value } : {}),
  };
}

function projectExplicitCandidate(
  value: Readonly<Record<string, unknown>>,
  explicitSchema: StandardSchemaV1,
  sourceKeySet: ReadonlySet<string>
): Readonly<Record<string, unknown>> {
  const explicitKeys = inputKeysOf(explicitSchema);
  if (explicitKeys === undefined) {
    return value;
  }
  const explicitKeySet = new Set(explicitKeys);
  const projected: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (explicitKeySet.has(key) || !sourceKeySet.has(key)) {
      projected[key] = item;
    }
  }
  return projected;
}

interface CompositeValidationOptions {
  readonly explicitForbidsAdditional: boolean;
  readonly explicitSchema: StandardSchemaV1 | undefined;
  readonly openAdditional: boolean;
  readonly sourceKeySet: ReadonlySet<string>;
  readonly sources: readonly UnboundSchemaSource[];
  readonly strictAdditional: boolean;
}

interface FullSourceOutcome {
  readonly source: UnboundSchemaSource;
  readonly value?: Readonly<Record<string, unknown>>;
}

function unknownKeyIssues(
  value: Readonly<Record<string, unknown>>,
  knownKeys: ReadonlySet<string>
): StandardSchemaV1.Issue[] {
  const issues: StandardSchemaV1.Issue[] = [];
  for (const key of Object.keys(value)) {
    if (!knownKeys.has(key)) {
      issues.push({ message: `Unrecognized key: "${key}"`, path: [key] });
    }
  }
  return issues;
}

function trackValidatedKeys(
  source: UnboundSchemaSource,
  parsed: Readonly<Record<string, unknown>> | undefined,
  validatedByKey: Map<string, unknown>,
  conflictedKeys: Set<string>
): void {
  if (parsed === undefined) {
    return;
  }
  const staticKeys = new Set(
    source.staticValues === undefined ? [] : Object.keys(source.staticValues)
  );
  for (const [key, next] of Object.entries(parsed)) {
    if (staticKeys.has(key)) {
      continue;
    }
    if (!validatedByKey.has(key)) {
      validatedByKey.set(key, next);
    } else if (!Object.is(validatedByKey.get(key), next)) {
      conflictedKeys.add(key);
    }
  }
}

function applyParsedKeys(
  source: UnboundSchemaSource,
  parsed: Readonly<Record<string, unknown>> | undefined,
  base: Readonly<Record<string, unknown>>,
  merged: Record<string, unknown>,
  conflictedKeys: ReadonlySet<string>,
  keyOwners: ReadonlyMap<string, number>,
  explicitKeySet: ReadonlySet<string>
): void {
  if (parsed === undefined) {
    return;
  }
  const staticKeys = new Set(
    source.staticValues === undefined ? [] : Object.keys(source.staticValues)
  );
  for (const [key, next] of Object.entries(parsed)) {
    if (staticKeys.has(key) || conflictedKeys.has(key)) {
      continue;
    }
    if (source.canPreparse || (base[key] === undefined && next !== undefined)) {
      merged[key] = next;
    }
  }
  if (!source.canPreparse) {
    return;
  }
  for (const key of source.keys) {
    if (
      !Object.hasOwn(parsed, key) &&
      (keyOwners.get(key) ?? 0) === 1 &&
      !explicitKeySet.has(key)
    ) {
      delete merged[key];
    }
  }
}

function applyFullSourceOutcomes(
  fullResults: readonly FullSourceOutcome[],
  base: Readonly<Record<string, unknown>>,
  merged: Record<string, unknown>,
  conflictedKeys: ReadonlySet<string>,
  explicitKeySet: ReadonlySet<string>
): ReadonlyMap<string, Readonly<Record<string, unknown>>> {
  const keyOwners = new Map<string, number>();
  for (const { source } of fullResults) {
    for (const key of source.keys) {
      keyOwners.set(key, (keyOwners.get(key) ?? 0) + 1);
    }
  }
  const parsedSlotValues = new Map<string, Readonly<Record<string, unknown>>>();
  for (const { source, value: parsed } of fullResults) {
    if (source.canPreparse && parsed !== undefined) {
      parsedSlotValues.set(source.slot, parsed);
    }
    applyParsedKeys(
      source,
      parsed,
      base,
      merged,
      conflictedKeys,
      keyOwners,
      explicitKeySet
    );
  }
  return parsedSlotValues;
}

async function validateSources(
  sources: readonly UnboundSchemaSource[],
  base: Readonly<Record<string, unknown>>,
  merged: Record<string, unknown>
): Promise<{
  readonly conflictedKeys: ReadonlySet<string>;
  readonly fullResults: readonly FullSourceOutcome[];
  readonly issues: readonly StandardSchemaV1.Issue[];
}> {
  const issues: StandardSchemaV1.Issue[] = [];
  const fullResults: FullSourceOutcome[] = [];
  const validatedByKey = new Map<string, unknown>();
  const conflictedKeys = new Set<string>();

  for (const source of sources) {
    if (!source.allKeysUnbound) {
      issues.push(...validatePartialSource(source, base, merged));
      continue;
    }
    const outcome = await validateFullSource(source, base);
    if (outcome.issues.length > 0) {
      issues.push(...outcome.issues);
      continue;
    }
    fullResults.push({
      source,
      ...(outcome.value === undefined ? {} : { value: outcome.value }),
    });
    trackValidatedKeys(source, outcome.value, validatedByKey, conflictedKeys);
  }

  return { conflictedKeys, fullResults, issues };
}

async function validateCompositeInput(
  value: unknown,
  {
    explicitForbidsAdditional,
    explicitSchema,
    openAdditional,
    sourceKeySet,
    sources,
    strictAdditional,
  }: CompositeValidationOptions
): Promise<StandardSchemaV1.Result<Record<string, unknown>>> {
  if (!isRecord(value)) {
    return { issues: [{ message: "Expected object" }] };
  }
  const explicitKeys =
    explicitSchema === undefined ? undefined : inputKeysOf(explicitSchema);
  const explicitHasUnknownKeys =
    explicitSchema !== undefined && explicitKeys === undefined;
  const knownKeys = new Set([...(explicitKeys ?? []), ...sourceKeySet]);
  const issues =
    strictAdditional && !explicitForbidsAdditional && !explicitHasUnknownKeys
      ? unknownKeyIssues(value, knownKeys)
      : [];

  const base: Record<string, unknown> =
    openAdditional || explicitHasUnknownKeys
      ? { ...value }
      : pickKeys(value, [...knownKeys]);

  if (explicitSchema !== undefined) {
    const candidate = projectExplicitCandidate(
      value,
      explicitSchema,
      sourceKeySet
    );
    const result = await explicitSchema["~standard"].validate(candidate);
    if (result.issues) {
      return { issues: [...result.issues, ...issues] };
    }
    if (isRecord(result.value)) {
      Object.assign(base, result.value);
    }
  }

  const merged: Record<string, unknown> = { ...base };
  const sourceOutcome = await validateSources(sources, base, merged);
  issues.push(...sourceOutcome.issues);
  if (issues.length > 0) {
    return { issues };
  }

  const parsedSlotValues = applyFullSourceOutcomes(
    sourceOutcome.fullResults,
    base,
    merged,
    sourceOutcome.conflictedKeys,
    new Set(explicitKeys ?? [])
  );
  PARSED_SLOT_VALUES.set(merged, parsedSlotValues);
  RAW_PIPELINE_INPUT.set(merged, base);
  return { value: merged };
}

function additionalPropertiesField(
  openAdditional: boolean,
  strictAdditional: boolean
): Record<string, boolean> {
  if (openAdditional) {
    return { additionalProperties: true };
  }
  if (strictAdditional) {
    return { additionalProperties: false };
  }
  return {};
}

export function synthesizePipelineSchema(
  explicitSchema: StandardSchemaV1 | undefined,
  stages: readonly PipelineStage[]
): StandardSchemaV1 | undefined {
  const { allowAdditional, forbidsAdditional, sources } =
    collectPipelineSchemaSources(stages);
  if (sources.length === 0) {
    return explicitSchema;
  }

  const { properties, required } = mergeJsonSchemaProperties(
    explicitSchema,
    sources
  );
  const sourceKeySet = new Set(sources.flatMap((source) => source.keys));

  const explicitJson =
    explicitSchema === undefined ? undefined : jsonSchemaOf(explicitSchema);
  const explicitForbidsAdditional =
    explicitJson?.additionalProperties === false;
  const explicitAllowsAdditional =
    explicitJson !== undefined &&
    explicitJson.additionalProperties !== undefined &&
    !explicitForbidsAdditional;
  const openAdditional =
    !explicitForbidsAdditional && (allowAdditional || explicitAllowsAdditional);
  const strictAdditional =
    !openAdditional && (explicitForbidsAdditional || forbidsAdditional);

  const buildJsonSchema = (): Record<string, unknown> => ({
    ...additionalPropertiesField(openAdditional, strictAdditional),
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
        validateCompositeInput(value, {
          explicitForbidsAdditional,
          explicitSchema,
          openAdditional,
          sourceKeySet,
          sources,
          strictAdditional,
        }),
      vendor: "marbles",
      version: 1,
    },
  };

  return composite;
}
