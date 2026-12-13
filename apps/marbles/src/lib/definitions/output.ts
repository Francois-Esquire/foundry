import type { StandardSchemaV1 } from "@standard-schema/spec";
import { type FlexibleSchema, Output } from "ai";
import type {
  AgentSettings,
  OutputSpec,
  ResolvedOutput,
} from "~/lib/definitions/types";

export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  return (
    typeof value === "object" &&
    value !== null &&
    "~standard" in value &&
    typeof value["~standard"] === "object" &&
    value["~standard"] !== null
  );
}

export function normalizeOutput<OUTPUT extends OutputSpec>(
  output: OUTPUT | undefined
): ResolvedOutput<OUTPUT> | undefined {
  if (output === undefined) {
    return undefined;
  }
  if (isStandardSchema(output)) {
    return Output.object({
      schema: output as FlexibleSchema<unknown>,
    }) as ResolvedOutput<OUTPUT>;
  }
  return output as ResolvedOutput<OUTPUT>;
}

export function normalizeSettings<OUTPUT extends OutputSpec>(
  settings: AgentSettings<OUTPUT> | undefined
): AgentSettings<ResolvedOutput<OUTPUT>> | undefined {
  if (settings === undefined) {
    return undefined;
  }
  if (!Object.hasOwn(settings, "output")) {
    return settings as unknown as AgentSettings<ResolvedOutput<OUTPUT>>;
  }
  const { output, ...rest } = settings;
  return {
    ...rest,
    output: normalizeOutput(output),
  } as AgentSettings<ResolvedOutput<OUTPUT>>;
}
