import { z } from "zod";
import {
  AGENT_DEFINITION,
  AGENT_META,
  AGENT_PROMPT,
  BUDGET_DECLARATION,
  DEFINITION_IDENTITY,
  DEFINITION_SOURCE,
  MONITOR_META,
  OBSERVER_META,
  PROVIDER_DECLARATION,
  SANDBOX_HANDLE,
  SANDBOX_PERSISTENT,
  SCHEDULE_META,
} from "~/lib/definitions/handles";
import type {
  ConnectedWorktreePolicy,
  CutWorktreePolicy,
  PermissionProfile,
  SandboxPolicy,
  WorktreePolicy,
} from "~/lib/definitions/types";
import { isPermissionProfile } from "~/lib/managers/permission-profiles";
import type {
  ConfiguredProvider,
  ProviderPlugin,
} from "~/lib/providers/plugins";

import { providerEntrySchema } from "~/lib/providers/store";
import { type BudgetDeclaration, isBudgetDeclaration } from "./budget";

export type PoolConfig = number | { readonly limit: number };
export interface MarblesConfig {
  readonly budgets?: readonly BudgetDeclaration[];
  readonly exclude?: readonly string[];
  readonly include?: readonly string[];
  readonly pool?: string;
  readonly pools?: Readonly<Record<string, PoolConfig>>;
  readonly profile?: PermissionProfile;
  readonly providers?: readonly (ProviderPlugin | ConfiguredProvider)[];
  readonly sandbox?: SandboxPolicy;
  readonly worktree?: boolean | WorktreePolicy;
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
const sandboxPolicySchema = z.custom<SandboxPolicy>(
  (value) =>
    typeof value === "boolean" || (typeof value === "object" && value !== null),
  "sandbox must be a boolean, sandbox spec, or sandbox() instance"
);
const cutWorktreePolicySchema = z.strictObject({
  base: z.string().trim().min(1).optional(),
  branch: z
    .union([
      z.string().trim().min(1),
      z.custom<NonNullable<CutWorktreePolicy["branch"]>>(
        (value) => typeof value === "function",
        "branch must be a string or function"
      ),
    ])
    .optional(),
  cleanup: z.enum(["always", "on-success", "never"]).optional(),
  ifNotGit: z.enum(["skip", "error"]).optional(),
});
const nonBlankPathSchema = z
  .string()
  .refine((value) => value.trim().length > 0, "worktree path cannot be blank");
const worktreeTargetSchema = z.union([
  nonBlankPathSchema,
  z.object({ root: nonBlankPathSchema }),
]);
const connectedWorktreePolicySchema = z.strictObject({
  connect: z.union([
    worktreeTargetSchema,
    z.custom<ConnectedWorktreePolicy["connect"]>(
      (value) => typeof value === "function",
      "connect must be a path, worktree handle, or function"
    ),
  ]),
  sameRepository: z.boolean().optional(),
});
const worktreePolicySchema = z.union([
  z.boolean(),
  connectedWorktreePolicySchema,
  cutWorktreePolicySchema,
]);
const profileSchema = z.custom<PermissionProfile>(
  (value) => isPermissionProfile(value),
  "profile must be a permission preset or profile object"
);
const budgetSchema = z.custom<BudgetDeclaration>(
  (value) => isBudgetDeclaration(value),
  'each budget must be created with budget("name", ...)'
);
const schema = z.strictObject({
  budgets: z.array(budgetSchema).readonly().optional(),
  exclude: z.array(patternSchema).readonly().optional(),
  include: z.array(patternSchema).readonly().optional(),
  pool: nameSchema.optional(),
  pools: z
    .record(
      nameSchema,
      z.union([limitSchema, z.strictObject({ limit: limitSchema })])
    )
    .optional(),
  profile: profileSchema.optional(),
  providers: z
    .array(
      z.union([
        providerSchema,
        z.object({
          entry: providerEntrySchema,
          implementation: providerSchema,
        }),
      ])
    )
    .readonly()
    .optional(),
  sandbox: sandboxPolicySchema.optional(),
  worktree: worktreePolicySchema.optional(),
});

const NON_CONFIG_MARKERS = [
  AGENT_DEFINITION,
  AGENT_META,
  AGENT_PROMPT,
  BUDGET_DECLARATION,
  DEFINITION_IDENTITY,
  DEFINITION_SOURCE,
  MONITOR_META,
  OBSERVER_META,
  PROVIDER_DECLARATION,
  SANDBOX_HANDLE,
  SANDBOX_PERSISTENT,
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
