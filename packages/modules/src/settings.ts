import { byCodeUnit } from "@foundry/lib/ordering";
import { ModuleError } from "./errors";

const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;

interface HostSetting {
  readonly ceiling: number;
  readonly default: number;
  readonly integer: boolean;
  readonly unit: string;
}

export const MODULE_SETTING_HOST_POLICY = {
  "artifacts.chunkBytes": setting(256 * KIB, 256 * KIB, "bytes"),
  "artifacts.maxFileBytes": setting(16 * MIB, 16 * MIB, "bytes"),
  "audit.maxTerminalEntries": setting(10_000, 10_000, "entries"),
  "audit.retentionDays": setting(30, 30, "days"),
  "authoring.deadline": setting(10 * 60 * 1000, 10 * 60 * 1000, "ms"),
  "authoring.maxSteps": setting(20, 20, "steps"),
  "authoring.source.maxBytes": setting(16_777_216, 16_777_216, "bytes"),
  "authoring.source.maxFileCodeUnits": setting(
    4_194_304,
    4_194_304,
    "UTF-16 code units"
  ),
  "authoring.source.maxFiles": setting(2048, 2048, "files"),
  "authoring.source.maxPathCharacters": setting(512, 512, "characters"),
  "explorer.pageSize": setting(100, 100, "entries"),
  "queues.authoring.concurrency": setting(1, 1, "runs"),
  "queues.workflows.concurrency": setting(1, 4, "runs"),
  "resources.cpus": { ceiling: 2, default: 1, integer: false, unit: "CPUs" },
  "resources.memoryBytes": setting(2 * GIB, 2 * GIB, "bytes"),
} as const satisfies Readonly<Record<string, HostSetting>>;

export type ModuleSettingKey = keyof typeof MODULE_SETTING_HOST_POLICY;
export type ModuleSettingsHostPolicy = Readonly<
  Record<ModuleSettingKey, HostSetting>
>;

export const MODULE_SETTING_KEYS = Object.freeze(
  Object.keys(MODULE_SETTING_HOST_POLICY).sort() as ModuleSettingKey[]
);

export const MODULE_RESOURCE_SETTING_KEYS = Object.freeze([
  "resources.cpus",
  "resources.memoryBytes",
] as const satisfies readonly ModuleSettingKey[]);

export const MODULE_GRANT_KEYS = Object.freeze([
  "artifacts.access",
  "host.operations",
  "network",
] as const);

export const MODULE_SANDBOX_IDLE_POLICY = "keep-on" as const;

export const MODULE_SANDBOX_IDLE_POLICIES = Object.freeze([
  "keep-on",
  "stop-on-idle",
] as const);

export type ModuleSandboxIdlePolicy =
  (typeof MODULE_SANDBOX_IDLE_POLICIES)[number];

export interface ModuleSandboxSettings {
  readonly idlePolicy?: ModuleSandboxIdlePolicy;
  readonly idleTimeoutMs?: number;
  readonly ttlMs?: number;
  readonly whenReleased?: "stop" | "keep";
}

export type ModuleSettingValues = Readonly<
  Partial<Record<ModuleSettingKey, number>>
>;

export type EffectiveModuleSettings = Readonly<
  Record<ModuleSettingKey, number>
> & {
  readonly "sandbox.idlePolicy": ModuleSandboxIdlePolicy;
  readonly "sandbox.idleTimeoutMs"?: number;
  readonly "sandbox.ttlMs"?: number;
  readonly "sandbox.whenReleased"?: "stop" | "keep";
};

export interface ModuleSettingProblem {
  readonly key: string;
  readonly message: string;
}

export type ModuleSettingsResolution =
  | { readonly effective: EffectiveModuleSettings; readonly ok: true }
  | { readonly ok: false; readonly problems: readonly ModuleSettingProblem[] };

export class ModuleSettingsError extends ModuleError {
  readonly problems: readonly ModuleSettingProblem[];

  constructor(problems: readonly ModuleSettingProblem[]) {
    super(
      "settings_invalid",
      `Module settings cannot be met: ${problems.map((problem) => problem.message).join("; ")}`,
      { details: { problems } }
    );
    this.problems = problems;
  }
}

export function parseModuleSettingKey(
  key: string
): { readonly key: ModuleSettingKey } | { readonly problem: string } {
  if ((MODULE_GRANT_KEYS as readonly string[]).includes(key)) {
    return {
      problem: `${key} is authority, not a setting: request it as a Capability or network access and approve it as a Grant`,
    };
  }
  if (key === "sandbox.idlePolicy") {
    return {
      problem:
        'sandbox.idlePolicy is a host sandbox policy ("keep-on" or "stop-on-idle"), not a numeric Module setting',
    };
  }
  return isModuleSettingKey(key)
    ? { key }
    : { problem: `${key} is not a Module setting` };
}

export function isModuleSandboxIdlePolicy(
  value: unknown
): value is ModuleSandboxIdlePolicy {
  return (
    typeof value === "string" &&
    (MODULE_SANDBOX_IDLE_POLICIES as readonly string[]).includes(value)
  );
}

export function parseModuleSandboxIdlePolicy(
  value: unknown
): ModuleSandboxIdlePolicy {
  if (!isModuleSandboxIdlePolicy(value)) {
    throw new ModuleSettingsError([
      {
        key: "sandbox.idlePolicy",
        message: `sandbox.idlePolicy must be one of ${MODULE_SANDBOX_IDLE_POLICIES.map((policy) => JSON.stringify(policy)).join(", ")}`,
      },
    ]);
  }
  return value;
}

export function resolveModuleSandboxLifetime(
  policy?: ModuleSandboxSettings
):
  | Pick<ModuleSandboxSettings, "idleTimeoutMs" | "ttlMs" | "whenReleased">
  | undefined {
  if (policy === undefined) {
    return undefined;
  }
  const problems = sandboxLifetimeProblems(policy);
  if (problems.length > 0) {
    throw new ModuleSettingsError(problems);
  }
  const lifetime: {
    idleTimeoutMs?: number;
    ttlMs?: number;
    whenReleased?: "stop" | "keep";
  } = {};
  if (policy.idleTimeoutMs !== undefined) {
    lifetime.idleTimeoutMs = policy.idleTimeoutMs;
  }
  if (policy.ttlMs !== undefined) {
    lifetime.ttlMs = policy.ttlMs;
  }
  if (policy.whenReleased !== undefined) {
    lifetime.whenReleased = policy.whenReleased;
  }
  return Object.keys(lifetime).length === 0
    ? undefined
    : Object.freeze(lifetime);
}

function sandboxLifetimeProblems(
  policy: ModuleSandboxSettings | undefined
): ModuleSettingProblem[] {
  if (policy === undefined) {
    return [];
  }
  const problems: ModuleSettingProblem[] = [];
  if (
    policy.idlePolicy !== undefined &&
    !isModuleSandboxIdlePolicy(policy.idlePolicy)
  ) {
    problems.push({
      key: "sandbox.idlePolicy",
      message: `sandbox.idlePolicy must be one of ${MODULE_SANDBOX_IDLE_POLICIES.map((entry) => JSON.stringify(entry)).join(", ")}`,
    });
  }
  if (
    policy.idleTimeoutMs !== undefined &&
    (!Number.isSafeInteger(policy.idleTimeoutMs) || policy.idleTimeoutMs <= 0)
  ) {
    problems.push({
      key: "sandbox.idleTimeoutMs",
      message: "sandbox.idleTimeoutMs must be a positive integer of ms",
    });
  }
  if (
    policy.ttlMs !== undefined &&
    (!Number.isSafeInteger(policy.ttlMs) || policy.ttlMs <= 0)
  ) {
    problems.push({
      key: "sandbox.ttlMs",
      message: "sandbox.ttlMs must be a positive integer of ms",
    });
  }
  if (
    policy.whenReleased !== undefined &&
    policy.whenReleased !== "stop" &&
    policy.whenReleased !== "keep"
  ) {
    problems.push({
      key: "sandbox.whenReleased",
      message: 'sandbox.whenReleased must be "stop" or "keep"',
    });
  }
  if (
    policy.idlePolicy === "stop-on-idle" &&
    policy.idleTimeoutMs === undefined
  ) {
    problems.push({
      key: "sandbox.idleTimeoutMs",
      message:
        'sandbox.idlePolicy "stop-on-idle" requires sandbox.idleTimeoutMs',
    });
  }
  if (policy.idlePolicy === "keep-on" && policy.idleTimeoutMs !== undefined) {
    problems.push({
      key: "sandbox.idleTimeoutMs",
      message:
        'sandbox.idlePolicy "keep-on" cannot be combined with sandbox.idleTimeoutMs',
    });
  }
  return problems;
}

function isModuleSettingKey(key: string): key is ModuleSettingKey {
  return Object.hasOwn(MODULE_SETTING_HOST_POLICY, key);
}

export function isResourceSettingKey(
  key: string
): key is (typeof MODULE_RESOURCE_SETTING_KEYS)[number] {
  return (MODULE_RESOURCE_SETTING_KEYS as readonly string[]).includes(key);
}

export function moduleSettingValueProblem(
  key: ModuleSettingKey,
  value: unknown,
  policy: ModuleSettingsHostPolicy = MODULE_SETTING_HOST_POLICY
): string | null {
  const host = policy[key];
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0 ||
    (host.integer && !Number.isSafeInteger(value))
  ) {
    return `${key} must be a positive ${host.integer ? "integer" : "number"} of ${host.unit}`;
  }
  return null;
}

export function parseModuleSettingValues(
  input: unknown,
  policy: ModuleSettingsHostPolicy = MODULE_SETTING_HOST_POLICY
): ModuleSettingValues {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ModuleSettingsError([
      { key: "", message: "Module settings must be an object" },
    ]);
  }
  const problems: ModuleSettingProblem[] = [];
  const values: Partial<Record<ModuleSettingKey, number>> = {};
  for (const [name, value] of Object.entries(input)) {
    const parsed = parseModuleSettingKey(name);
    if ("problem" in parsed) {
      problems.push({ key: name, message: parsed.problem });
      continue;
    }
    const { key } = parsed;
    const valueProblem = moduleSettingValueProblem(key, value, policy);
    if (valueProblem !== null) {
      problems.push({ key, message: valueProblem });
      continue;
    }
    const number = value as number;
    if (number > policy[key].ceiling) {
      problems.push({ key, message: aboveCeiling(key, number, policy) });
      continue;
    }
    values[key] = number;
  }
  if (problems.length > 0) {
    throw new ModuleSettingsError(problems);
  }
  return Object.freeze(sortedValues(values));
}

export function resolveModuleSettings(input: {
  readonly requests: ModuleSettingRequests;
  readonly sandbox?: ModuleSandboxSettings;
  readonly user?: ModuleSettingValues;
  readonly policy?: ModuleSettingsHostPolicy;
}): ModuleSettingsResolution {
  const policy = input.policy ?? MODULE_SETTING_HOST_POLICY;
  const { requests } = input;
  const problems: ModuleSettingProblem[] = [
    ...sandboxLifetimeProblems(input.sandbox),
  ];
  const effective: Partial<Record<ModuleSettingKey, number>> = {};
  for (const key of MODULE_SETTING_KEYS) {
    const resolved = resolveSetting(
      key,
      policy,
      requests[key],
      input.user?.[key]
    );
    if (typeof resolved === "string") {
      problems.push({ key, message: resolved });
    } else {
      effective[key] = resolved;
    }
  }
  if (problems.length > 0) {
    return { ok: false, problems: Object.freeze(problems) };
  }
  const idlePolicy =
    input.sandbox?.idlePolicy ??
    (input.sandbox?.idleTimeoutMs === undefined
      ? MODULE_SANDBOX_IDLE_POLICY
      : "stop-on-idle");
  return {
    effective: Object.freeze({
      ...(effective as Record<ModuleSettingKey, number>),
      "sandbox.idlePolicy": idlePolicy,
      ...(input.sandbox?.idleTimeoutMs === undefined
        ? {}
        : { "sandbox.idleTimeoutMs": input.sandbox.idleTimeoutMs }),
      ...(input.sandbox?.ttlMs === undefined
        ? {}
        : { "sandbox.ttlMs": input.sandbox.ttlMs }),
      ...(input.sandbox?.whenReleased === undefined
        ? {}
        : { "sandbox.whenReleased": input.sandbox.whenReleased }),
    }),
    ok: true,
  };
}

function resolveSetting(
  key: ModuleSettingKey,
  policy: ModuleSettingsHostPolicy,
  request: ModuleSettingRequest | undefined,
  user: number | undefined
): number | string {
  const host = policy[key];
  const minimum = request?.minimum;
  if (minimum !== undefined && minimum > host.ceiling) {
    return `The Module requires ${key} of at least ${minimum} ${host.unit}; this host allows at most ${host.ceiling}`;
  }
  if (user === undefined) {
    const preferred = request?.default ?? host.default;
    return Math.min(Math.max(preferred, minimum ?? 0), host.ceiling);
  }
  const problem = moduleSettingValueProblem(key, user, policy);
  if (problem !== null) {
    return problem;
  }
  if (user > host.ceiling) {
    return aboveCeiling(key, user, policy);
  }
  if (minimum !== undefined && user < minimum) {
    return `${key} is set to ${user} ${host.unit}; the Module requires at least ${minimum}`;
  }
  return user;
}

export function requireModuleSettings(
  input: Parameters<typeof resolveModuleSettings>[0]
): EffectiveModuleSettings {
  const resolution = resolveModuleSettings(input);
  if (!resolution.ok) {
    throw new ModuleSettingsError(resolution.problems);
  }
  return resolution.effective;
}

export function withModuleSettingDefaults(
  defaults: ModuleSettingValues,
  policy: ModuleSettingsHostPolicy = MODULE_SETTING_HOST_POLICY
): ModuleSettingsHostPolicy {
  const next: Record<ModuleSettingKey, HostSetting> = { ...policy };
  for (const [key, value] of Object.entries(defaults) as [
    ModuleSettingKey,
    number,
  ][]) {
    next[key] = {
      ...policy[key],
      default: Math.min(value, policy[key].ceiling),
    };
  }
  return Object.freeze(next);
}

export interface ModuleSettingRequest {
  readonly default?: number;
  readonly minimum?: number;
}

export type ModuleSettingRequests = Readonly<
  Partial<Record<ModuleSettingKey, ModuleSettingRequest>>
>;

function aboveCeiling(
  key: ModuleSettingKey,
  value: number,
  policy: ModuleSettingsHostPolicy
): string {
  const host = policy[key];
  return `${key} is set to ${value} ${host.unit}; this host allows at most ${host.ceiling}`;
}

function sortedValues(
  values: Partial<Record<ModuleSettingKey, number>>
): Partial<Record<ModuleSettingKey, number>> {
  return Object.fromEntries(
    Object.entries(values).sort(byCodeUnit(([key]) => key))
  );
}

function setting(
  defaultValue: number,
  ceiling: number,
  unit: string
): HostSetting {
  return { ceiling, default: defaultValue, integer: true, unit };
}
