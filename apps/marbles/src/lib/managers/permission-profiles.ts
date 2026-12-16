import {
  createDefaultHarnessProfile,
  type HarnessPermissionProfile,
  RUNTIME_MODES,
  type RuntimeMode,
} from "@foundry/agents/harness";

const PERMISSION_CAPABILITIES = [
  "read",
  "search",
  "edit",
  "shell",
  "web",
] as const;

export type PermissionCapability = (typeof PERMISSION_CAPABILITIES)[number];

const PERMISSION_PRESETS = ["read-only", "edit", "full"] as const;

export type PermissionPreset = (typeof PERMISSION_PRESETS)[number];

export interface PortablePermissionProfile {
  readonly allow?: readonly PermissionCapability[];
  readonly allowedTools?: readonly string[];
  readonly deny?: readonly PermissionCapability[];
  readonly disallowedTools?: readonly string[];
  readonly maxSteps?: number;
  readonly mode?: "scheduled" | "attended";
  readonly preset?: PermissionPreset;
  readonly runtimeMode?: RuntimeMode;
  readonly unresolved?: "ask" | "deny";
}

export type PermissionProfile = PermissionPreset | PortablePermissionProfile;

const CAPABILITY_SET: ReadonlySet<string> = new Set(PERMISSION_CAPABILITIES);
const PRESET_SET: ReadonlySet<string> = new Set(PERMISSION_PRESETS);
const RUNTIME_MODE_SET: ReadonlySet<string> = new Set(RUNTIME_MODES);
const NATIVE_ROUTING_MODES: ReadonlySet<RuntimeMode> = new Set([
  "auto",
  "full-access",
]);
const ALLOWED_PROFILE_KEYS: ReadonlySet<string> = new Set([
  "allow",
  "allowedTools",
  "deny",
  "disallowedTools",
  "maxSteps",
  "mode",
  "preset",
  "runtimeMode",
  "unresolved",
]);

type CapabilityToolMap = Readonly<
  Record<PermissionCapability, readonly string[]>
>;

const HARNESS_CAPABILITY_TOOLS: Readonly<Record<string, CapabilityToolMap>> = {
  antigravity: {
    edit: [
      "write_file",
      "edit_file",
      "replace_file_content",
      "multi_replace_file_content",
      "write_to_file",
    ],
    read: [
      "read_file",
      "list_dir",
      "view_file",
      "view_file_outline",
      "view_code_item",
    ],
    search: ["find_by_name", "grep_search", "glob", "grep"],
    shell: ["run_command", "command_status", "send_command_input"],
    web: ["search_web", "read_url_content"],
  },
  builtin: {
    edit: ["edit", "write"],
    read: ["read"],
    search: ["glob", "grep"],
    shell: ["bash"],
    web: [],
  },
  "claude-code": {
    edit: ["Edit", "Write", "MultiEdit", "NotebookEdit"],
    read: ["Read", "LS", "NotebookRead"],
    search: ["Glob", "Grep"],
    shell: ["Bash"],
    web: ["WebFetch", "WebSearch"],
  },
  codex: {
    edit: ["Edit", "Write", "fileChange"],
    read: ["Read"],
    search: ["Glob", "Grep"],
    shell: ["Bash", "shell"],
    web: ["WebFetch", "WebSearch"],
  },
  cursor: {
    edit: [
      "Edit",
      "Write",
      "Delete",
      "edit",
      "delete",
      "fileChange",
      "applyAgentDiff",
    ],
    read: ["Read", "LS", "read", "ls", "readLints", "readTodos"],
    search: ["Glob", "Grep", "glob", "grep", "semSearch"],
    shell: ["Bash", "shell"],
    web: ["WebFetch", "WebSearch", "webFetch", "webSearch"],
  },
  opencode: {
    edit: ["edit", "write", "patch"],
    read: ["read", "list"],
    search: ["glob", "grep"],
    shell: ["shell", "execute", "bash"],
    web: ["webfetch", "websearch"],
  },
  pi: {
    edit: ["edit", "write"],
    read: ["read", "ls"],
    search: ["grep", "find"],
    shell: ["bash"],
    web: [],
  },
};

const DEFAULT_CAPABILITY_TOOLS: CapabilityToolMap = {
  edit: ["edit", "write", "Edit", "Write", "edit_file", "write_file"],
  read: ["read", "Read", "read_file"],
  search: ["glob", "grep", "Glob", "Grep", "find_by_name", "grep_search"],
  shell: ["bash", "Bash", "shell", "run_command"],
  web: ["WebFetch", "WebSearch", "search_web"],
};

interface PresetSpec {
  readonly allow: readonly PermissionCapability[];
  readonly deny?: readonly PermissionCapability[];
  readonly mode?: "scheduled" | "attended";
  readonly runtimeMode?: RuntimeMode;
  readonly unresolved?: "ask" | "deny";
}

const PRESET_SPECS: Readonly<Record<PermissionPreset, PresetSpec>> = {
  edit: {
    allow: ["read", "search", "edit"],
  },
  full: {
    allow: ["read", "search", "edit", "shell", "web"],
    runtimeMode: "full-access",
  },
  "read-only": {
    allow: ["read", "search"],
    deny: ["edit", "shell", "web"],
    unresolved: "deny",
  },
};

function toolMapFor(harness: string | undefined): CapabilityToolMap {
  if (harness === undefined) {
    return DEFAULT_CAPABILITY_TOOLS;
  }
  const normalized = harness.toLowerCase();
  return HARNESS_CAPABILITY_TOOLS[normalized] ?? DEFAULT_CAPABILITY_TOOLS;
}

function expandCapabilities(
  capabilities: readonly PermissionCapability[] | undefined,
  harness: string | undefined
): string[] {
  if (capabilities === undefined || capabilities.length === 0) {
    return [];
  }
  const map = toolMapFor(harness);
  const tools: string[] = [];
  for (const capability of capabilities) {
    if (!CAPABILITY_SET.has(capability)) {
      throw new RangeError(
        `Unknown permission capability "${String(capability)}". Expected one of: ${PERMISSION_CAPABILITIES.join(", ")}.`
      );
    }
    tools.push(...map[capability]);
  }
  return tools;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function isStringArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

function isCapabilityArray(
  value: unknown
): value is readonly PermissionCapability[] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) => typeof entry === "string" && CAPABILITY_SET.has(entry)
    )
  );
}

function isPermissionPreset(value: unknown): value is PermissionPreset {
  return typeof value === "string" && PRESET_SET.has(value);
}

const FIELD_VALIDATORS: Readonly<
  Record<string, (value: unknown) => string | undefined>
> = {
  allow: (value) =>
    isCapabilityArray(value)
      ? undefined
      : "profile.allow must be an array of valid permission capabilities",
  allowedTools: (value) =>
    isStringArray(value)
      ? undefined
      : "profile.allowedTools must be an array of strings",
  deny: (value) =>
    isCapabilityArray(value)
      ? undefined
      : "profile.deny must be an array of valid permission capabilities",
  disallowedTools: (value) =>
    isStringArray(value)
      ? undefined
      : "profile.disallowedTools must be an array of strings",
  maxSteps: (value) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 1
      ? undefined
      : "profile.maxSteps must be a positive safe integer",
  mode: (value) =>
    value === "scheduled" || value === "attended"
      ? undefined
      : 'profile.mode must be "scheduled" or "attended"',
  preset: (value) =>
    isPermissionPreset(value)
      ? undefined
      : `unknown permission preset "${String(value)}"`,
  runtimeMode: (value) =>
    typeof value === "string" && RUNTIME_MODE_SET.has(value)
      ? undefined
      : `unknown profile.runtimeMode "${String(value)}"`,
  unresolved: (value) =>
    value === "ask" || value === "deny"
      ? undefined
      : 'profile.unresolved must be "ask" or "deny"',
};

function profileValidationError(value: unknown): string | undefined {
  if (isPermissionPreset(value)) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "profile must be a permission preset or profile object";
  }
  for (const [key, fieldValue] of Object.entries(
    value as Record<string, unknown>
  )) {
    if (!ALLOWED_PROFILE_KEYS.has(key)) {
      return `unknown permission profile key "${key}"`;
    }
    if (fieldValue === undefined) {
      continue;
    }
    const error = FIELD_VALIDATORS[key]?.(fieldValue);
    if (error !== undefined) {
      return error;
    }
  }
  return undefined;
}

export function isPermissionProfile(
  value: unknown
): value is PermissionProfile {
  return profileValidationError(value) === undefined;
}

export function requestedRuntimeModeOf(
  profile: PermissionProfile | undefined
): RuntimeMode | undefined {
  if (profile === undefined) {
    return undefined;
  }
  if (typeof profile === "string") {
    return PRESET_SPECS[profile].runtimeMode;
  }
  return (
    profile.runtimeMode ??
    (profile.preset === undefined
      ? undefined
      : PRESET_SPECS[profile.preset].runtimeMode)
  );
}

export function profileModeOf(
  profile: PermissionProfile | undefined,
  fallback: "scheduled" | "attended" = "attended"
): "scheduled" | "attended" {
  if (profile === undefined) {
    return fallback;
  }
  if (typeof profile === "string") {
    return PRESET_SPECS[profile].mode ?? fallback;
  }
  return (
    profile.mode ??
    (profile.preset === undefined
      ? fallback
      : (PRESET_SPECS[profile.preset].mode ?? fallback))
  );
}

export function withUnresolvedDeny(
  profile: PermissionProfile | undefined
): PermissionProfile {
  if (profile === undefined) {
    return { mode: "scheduled", unresolved: "deny" };
  }
  if (typeof profile === "string") {
    return { preset: profile, unresolved: "deny" };
  }
  return { ...profile, unresolved: "deny" };
}

export interface ResolvePermissionProfileOptions {
  readonly base?: HarnessPermissionProfile;
  readonly harness?: string;
  readonly maxSteps?: number;
  readonly requestedRuntimeMode?: RuntimeMode;
  readonly runtimeMode?: RuntimeMode;
}

function presetSpecOf(
  preset: PermissionPreset | undefined
): PresetSpec | undefined {
  if (preset === undefined) {
    return undefined;
  }
  const spec = PRESET_SPECS[preset];
  if (spec === undefined) {
    throw new RangeError(
      `Unknown permission preset "${String(preset)}". Expected one of: ${PERMISSION_PRESETS.join(", ")}.`
    );
  }
  return spec;
}

function assertCompatibleRuntimeMode(
  spec: PortablePermissionProfile,
  denyCapabilities: readonly PermissionCapability[],
  unresolved: "ask" | "deny",
  modes: readonly (RuntimeMode | undefined)[]
): void {
  const nativeMode = modes.find(
    (mode): mode is RuntimeMode =>
      mode !== undefined && NATIVE_ROUTING_MODES.has(mode)
  );
  if (nativeMode === undefined) {
    return;
  }
  if (spec.preset === "read-only") {
    throw new RangeError(
      `Permission profile "read-only" cannot be combined with runtimeMode "${nativeMode}", which routes tool approvals natively.`
    );
  }
  if (denyCapabilities.length > 0) {
    throw new RangeError(
      `Permission profile with deny capabilities (${denyCapabilities.join(", ")}) cannot be combined with runtimeMode "${nativeMode}", which routes tool approvals natively.`
    );
  }
  const isPortableProfile =
    spec.preset !== undefined ||
    spec.allow !== undefined ||
    spec.deny !== undefined;
  if (
    (spec.unresolved === "deny" || unresolved === "deny") &&
    (nativeMode === "full-access" || isPortableProfile)
  ) {
    throw new RangeError(
      `Permission profile with unresolved: "deny" cannot be combined with runtimeMode "${nativeMode}", which routes tool approvals natively.`
    );
  }
}

function resolveCodexDeniedCapabilities(
  denyCapabilities: readonly PermissionCapability[],
  allowedTools: readonly string[]
): {
  readonly allowedTools: readonly string[];
  readonly disallowedCapabilities: readonly PermissionCapability[];
  readonly enforceApprovalRequired: boolean;
} {
  const hasNonWriteDeny = denyCapabilities.some((cap) => cap !== "edit");
  if (!hasNonWriteDeny) {
    return {
      allowedTools,
      disallowedCapabilities: denyCapabilities,
      enforceApprovalRequired: false,
    };
  }
  const deniedNonWriteTools = new Set(
    expandCapabilities(
      denyCapabilities.filter((cap) => cap !== "edit"),
      "codex"
    ).map((tool) => tool.toLowerCase())
  );
  return {
    allowedTools: allowedTools.filter(
      (tool) => !deniedNonWriteTools.has(tool.toLowerCase())
    ),
    disallowedCapabilities: denyCapabilities.filter((cap) => cap === "edit"),
    enforceApprovalRequired: true,
  };
}

function resolveToolLists(
  spec: PortablePermissionProfile,
  preset: PresetSpec | undefined,
  denyCapabilities: readonly PermissionCapability[],
  defaults: HarnessPermissionProfile,
  harness: string | undefined
): {
  readonly allowedTools: readonly string[];
  readonly disallowedTools: readonly string[];
  readonly enforceApprovalRequired: boolean;
} {
  const expandedAllow = [
    ...expandCapabilities(preset?.allow, harness),
    ...expandCapabilities(spec.allow, harness),
  ];
  const hasExplicitAllow =
    spec.allowedTools !== undefined ||
    spec.allow !== undefined ||
    preset !== undefined;
  const baseAllowed = hasExplicitAllow
    ? uniqueStrings([...expandedAllow, ...(spec.allowedTools ?? [])])
    : defaults.allowedTools;

  const codexAdjusted =
    harness?.toLowerCase() === "codex"
      ? resolveCodexDeniedCapabilities(denyCapabilities, baseAllowed)
      : undefined;
  const allowedTools = codexAdjusted?.allowedTools ?? baseAllowed;
  const effectiveDeny =
    codexAdjusted?.disallowedCapabilities ?? denyCapabilities;
  const hasExplicitDeny =
    spec.disallowedTools !== undefined || effectiveDeny.length > 0;
  const disallowedTools = hasExplicitDeny
    ? uniqueStrings([
        ...expandCapabilities(effectiveDeny, harness),
        ...(spec.disallowedTools ?? []),
      ])
    : defaults.disallowedTools;

  return {
    allowedTools,
    disallowedTools,
    enforceApprovalRequired: codexAdjusted?.enforceApprovalRequired === true,
  };
}

export function resolvePermissionProfile(
  input: PermissionProfile | undefined,
  options: ResolvePermissionProfileOptions = {}
): HarnessPermissionProfile {
  const defaults = options.base ?? createDefaultHarnessProfile();
  if (input === undefined) {
    return createDefaultHarnessProfile({
      ...defaults,
      ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
      ...(options.runtimeMode === undefined
        ? {}
        : { runtimeMode: options.runtimeMode }),
    });
  }
  const validationError = profileValidationError(input);
  if (validationError !== undefined) {
    throw new RangeError(`Invalid permission profile: ${validationError}.`);
  }
  const spec: PortablePermissionProfile =
    typeof input === "string" ? { preset: input } : input;
  const preset = presetSpecOf(spec.preset);
  const denyCapabilities = [...(preset?.deny ?? []), ...(spec.deny ?? [])];
  const baseUnresolved =
    spec.unresolved ?? preset?.unresolved ?? defaults.unresolved;
  const effectiveRuntimeMode =
    options.runtimeMode ?? spec.runtimeMode ?? preset?.runtimeMode;
  assertCompatibleRuntimeMode(spec, denyCapabilities, baseUnresolved, [
    options.requestedRuntimeMode,
    effectiveRuntimeMode,
  ]);

  const { allowedTools, disallowedTools, enforceApprovalRequired } =
    resolveToolLists(spec, preset, denyCapabilities, defaults, options.harness);
  const unresolved = enforceApprovalRequired ? "deny" : baseUnresolved;
  const runtimeMode =
    enforceApprovalRequired && effectiveRuntimeMode === undefined
      ? "approval-required"
      : effectiveRuntimeMode;

  return createDefaultHarnessProfile({
    allowedTools,
    disallowedTools,
    maxSteps: options.maxSteps ?? spec.maxSteps ?? defaults.maxSteps,
    mode: spec.mode ?? preset?.mode ?? defaults.mode,
    ...(runtimeMode === undefined ? {} : { runtimeMode }),
    unresolved,
  });
}
