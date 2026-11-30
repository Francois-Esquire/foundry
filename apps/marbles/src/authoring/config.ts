import { z } from "zod";
import {
  AGENT_DEFINITION,
  AGENT_META,
  AGENT_PROMPT,
  DEFINITION_IDENTITY,
  MONITOR_META,
  OBSERVER_META,
  PROVIDER_DECLARATION,
  SANDBOX_HANDLE,
  SCHEDULE_META,
} from "~/lib/definitions/handles";
import type { ProviderPlugin } from "~/lib/providers/plugins";

export type PoolConfig = number | { readonly limit: number };
export interface MarblesConfig {
  readonly exclude?: readonly string[];
  readonly include?: readonly string[];
  readonly pool?: string;
  readonly pools?: Readonly<Record<string, PoolConfig>>;
  readonly providers?: readonly ProviderPlugin[];
}
export function defineConfig(config: MarblesConfig): MarblesConfig {
  return config;
}

const limitSchema = z.custom<number>(
  (n) =>
    typeof n === "number" &&
    (n === Number.POSITIVE_INFINITY || (Number.isInteger(n) && n >= 1)),
  "a pool limit must be a positive integer or Infinity"
);
const nameSchema = z
  .string()
  .refine(
    (value) => value.length > 0 && value.trim() === value,
    "a pool name must be non-blank with no leading or trailing whitespace"
  );
const patternSchema = z
  .string()
  .refine(
    (value) => value.length > 0 && value.trim() === value,
    "a file pattern must be non-blank with no leading or trailing whitespace"
  );
const providerSchema = z.custom<ProviderPlugin>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { create?: unknown }).create === "function",
  "each provider must be a provider plugin with an id and create()"
);
const schema = z.strictObject({
  exclude: z.array(patternSchema).readonly().optional(),
  include: z.array(patternSchema).readonly().optional(),
  pool: nameSchema.optional(),
  pools: z
    .record(
      nameSchema,
      z.union([limitSchema, z.strictObject({ limit: limitSchema })])
    )
    .optional(),
  providers: z.array(providerSchema).readonly().optional(),
});

const NON_CONFIG_MARKERS = [
  AGENT_DEFINITION,
  AGENT_META,
  AGENT_PROMPT,
  DEFINITION_IDENTITY,
  MONITOR_META,
  OBSERVER_META,
  PROVIDER_DECLARATION,
  SANDBOX_HANDLE,
  SCHEDULE_META,
] as const;

export function configOf(
  file: string,
  value: unknown
): MarblesConfig | undefined {
  if (
    typeof value !== "object" ||
    value === null ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null) ||
    "kind" in value ||
    NON_CONFIG_MARKERS.some((marker) => marker in value)
  ) {
    return;
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`${file}: invalid Marbles config: ${parsed.error.message}`);
  }
  return parsed.data;
}
