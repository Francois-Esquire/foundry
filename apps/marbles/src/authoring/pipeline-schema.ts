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
  const json = jsonSchemaOf(definition.output, "output");
  if (!(json && json.type === "object" && isRecord(json.properties))) {
    return undefined;
  }
  return new Set(Object.keys(json.properties));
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

function collectTargetSchemaSource(
  target: PipelineTarget,
  prevProducedKeys: ReadonlySet<string> | "unknown"
): {
  readonly allowAdditional: boolean;
  readonly source?: UnboundSchemaSource;
} {
  if (isBoundDefinition(target) && target.binding.kind === "mapper") {
    return { allowAdditional: true };
  }
  const definition = unwrapTarget(target);
  if (definition.input === undefined) {
    return { allowAdditional: false };
  }
  const json = jsonSchemaOf(definition.input);
  if (!(json && json.type === "object" && isRecord(json.properties))) {
    return { allowAdditional: true };
  }
  const targetAllowsAdditional =
    json.additionalProperties !== undefined &&
    json.additionalProperties !== false;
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
    return { allowAdditional: targetAllowsAdditional };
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
    if (prevKnown !== undefined && requiredInSchema.has(key)) {
      requiredKeys.add(key);
    }
  }
  const allKeysUnbound =
    prevKnown !== undefined &&
    allKeys.every((key) => !prevKnown.has(key) || staticKeys.has(key));
  return {
    allowAdditional: targetAllowsAdditional,
    source: {
      allKeysUnbound,
      keys: unboundKeys,
      properties,
      requiredKeys,
      schema: definition.input,
      ...(staticValues === undefined ? {} : { staticValues }),
    },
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

function collectPipelineSchemaSources(stages: readonly PipelineStage[]): {
  readonly allowAdditional: boolean;
  readonly sources: UnboundSchemaSource[];
} {
  const sources: UnboundSchemaSource[] = [];
  let prevProduced: ReadonlySet<string> | "unknown" = new Set<string>();
  let allowAdditional = false;

  for (const stage of stages) {
    if (stage.kind === "do") {
      prevProduced = "unknown";
      continue;
    }
    if (stage.kind === "next") {
      if (stage.mapper === undefined) {
        const collected = collectTargetSchemaSource(stage.target, prevProduced);
        allowAdditional ||= collected.allowAdditional;
        if (collected.source !== undefined) {
          sources.push(collected.source);
        }
      } else {
        allowAdditional = true;
      }
      prevProduced = outputKeysOf(unwrapTarget(stage.target)) ?? "unknown";
      continue;
    }
    const branches =
      stage.kind === "parallel-array"
        ? stage.branches
        : Object.values(stage.branches);
    for (const branch of branches) {
      const collected = collectTargetSchemaSource(branch, prevProduced);
      allowAdditional ||= collected.allowAdditional;
      if (collected.source !== undefined) {
        sources.push(collected.source);
      }
    }
    prevProduced =
      stage.kind === "parallel-record"
        ? new Set(Object.keys(stage.branches))
        : new Set<string>();
  }

  return { allowAdditional, sources };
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
  merged: Readonly<Record<string, unknown>>
): Promise<readonly StandardSchemaV1.Issue[]> {
  const projected = pickKeys(merged, source.keys);
  const candidate =
    source.staticValues === undefined
      ? projected
      : { ...projected, ...source.staticValues };
  const result = await source.schema["~standard"].validate(candidate);
  return result.issues ?? [];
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

async function validateCompositeInput(
  value: unknown,
  explicitSchema: StandardSchemaV1 | undefined,
  sources: readonly UnboundSchemaSource[],
  sourceKeySet: ReadonlySet<string>
): Promise<StandardSchemaV1.Result<Record<string, unknown>>> {
  if (!isRecord(value)) {
    return { issues: [{ message: "Expected object" }] };
  }
  const merged: Record<string, unknown> = { ...value };
  if (explicitSchema !== undefined) {
    const candidate = projectExplicitCandidate(
      value,
      explicitSchema,
      sourceKeySet
    );
    const result = await explicitSchema["~standard"].validate(candidate);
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
  const { allowAdditional, sources } = collectPipelineSchemaSources(stages);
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
  const openAdditional =
    allowAdditional && explicitJson?.additionalProperties !== false;

  const buildJsonSchema = (): Record<string, unknown> => ({
    ...(openAdditional ? { additionalProperties: true } : {}),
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
        validateCompositeInput(value, explicitSchema, sources, sourceKeySet),
      vendor: "marbles",
      version: 1,
    },
  };

  return composite;
}
