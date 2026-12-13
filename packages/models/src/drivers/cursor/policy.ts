import {
  type HarnessCapabilities,
  type HarnessPermissionProfile,
  type HarnessPolicyPreflightContext,
  type HarnessPolicyRestriction,
  type HarnessPolicyScope,
  type RuntimeMode,
  validateHarnessProfile,
} from "@foundry/core/agents";
import type { CursorSettingSource } from "./protocol";

export const CURSOR_SUPPORTED_RUNTIME_MODES: readonly RuntimeMode[] = [
  "auto",
  "full-access",
];

export const CURSOR_NATIVE_CODING_TOOLS: readonly string[] = [
  "Bash",
  "Delete",
  "Edit",
  "Glob",
  "Grep",
  "LS",
  "Read",
  "Task",
  "WebFetch",
  "WebSearch",
  "Write",
  "applyAgentDiff",
  "askQuestion",
  "await",
  "delete",
  "edit",
  "fileChange",
  "generateImage",
  "glob",
  "grep",
  "ls",
  "mcp",
  "read",
  "readLints",
  "readTodos",
  "semSearch",
  "shell",
  "task",
  "updateTodos",
  "webFetch",
  "webSearch",
];

export const CURSOR_CAPABILITIES: HarnessCapabilities = {
  deferredApprovals: false,
  deferredQuestions: false,
  detach: false,
  enforcesApprovalHook: false,
  interruption: true,
  nativeAutoReview: true,
  nativeCodingTools: true,
  nativeQuestions: false,
  nativeTools: CURSOR_NATIVE_CODING_TOOLS,
  resume: true,
  steering: true,
  structuredOutput: false,
  supportedRuntimeModes: CURSOR_SUPPORTED_RUNTIME_MODES,
};

const NATIVE_TOOL_SET = new Set(
  CURSOR_NATIVE_CODING_TOOLS.map((tool) => tool.toLowerCase())
);

const AUTO_SETTING_SOURCES: readonly CursorSettingSource[] = [
  "user",
  "team",
  "mdm",
  "plugins",
];

export interface CursorRuntimePosture {
  readonly autoReview: boolean;
  readonly mode: "auto" | "full-access";
  readonly sandboxOptions: { readonly enabled: boolean };
  readonly settingSources: readonly CursorSettingSource[];
}

export interface ResolveCursorPostureOptions {
  readonly attachedHostTools?: readonly string[];
  readonly hasCallerApprovalHook?: boolean;
  readonly inMicrosandbox?: boolean;
  readonly nativeCodingTools?: boolean;
}

function baseToolName(pattern: string): string {
  const paren = pattern.indexOf("(");
  return (paren === -1 ? pattern : pattern.slice(0, paren)).trim();
}

export function isCursorNativeCodingTool(tool: string): boolean {
  const base = baseToolName(tool);
  return base.length > 0 && NATIVE_TOOL_SET.has(base.toLowerCase());
}

export function resolveCursorPosture(
  profile: HarnessPermissionProfile,
  options: ResolveCursorPostureOptions = {}
): CursorRuntimePosture {
  validateHarnessProfile(profile);
  const requested = profile.runtimeMode ?? "auto";
  if (requested !== "auto" && requested !== "full-access") {
    throw new Error(
      `Cursor does not support runtime mode "${requested}". Supported runtime modes are "auto" and "full-access".`
    );
  }

  if (options.nativeCodingTools === false) {
    throw new Error(
      "Cursor always enables native coding tools through @cursor/sdk and cannot enforce nativeCodingTools: false."
    );
  }

  if (options.hasCallerApprovalHook === true) {
    throw new Error(
      `Cursor runtime mode "${requested}" routes native coding tool approvals natively and cannot enforce a caller approvalHook on native coding tools.`
    );
  }

  const attachedHostTools = new Set(options.attachedHostTools ?? []);
  const unsupportedDisallowed = profile.disallowedTools.find((tool) => {
    const base = baseToolName(tool);
    return (
      base.length === 0 ||
      isCursorNativeCodingTool(base) ||
      !attachedHostTools.has(base)
    );
  });
  if (unsupportedDisallowed !== undefined) {
    throw new Error(
      `Cursor cannot enforce deny restriction "${unsupportedDisallowed}" on native tools through @cursor/sdk. Remove this restriction or use Claude Code.`
    );
  }

  if (requested === "full-access") {
    return {
      autoReview: false,
      mode: "full-access",
      sandboxOptions: { enabled: false },
      settingSources: AUTO_SETTING_SOURCES,
    };
  }

  return {
    autoReview: true,
    mode: "auto",
    sandboxOptions: { enabled: options.inMicrosandbox !== true },
    settingSources: AUTO_SETTING_SOURCES,
  };
}

const CURSOR_UNENFORCEABLE_SCOPES: readonly HarnessPolicyScope[] = [
  "*",
  "fs.read",
  "mcp.tool",
  "tool.call",
  "web.fetch",
].map((action) => ({ action, target: { kind: "any" } }));

function isNonNativeToolCallTarget(targetValue: string): boolean {
  const normalized = targetValue.trim().toLowerCase();
  return normalized.length > 0 && !isCursorNativeCodingTool(normalized);
}

function isAttachedHostToolTarget(
  targetValue: string,
  attachedHostToolsLower: ReadonlySet<string>
): boolean {
  const normalized = targetValue.trim().toLowerCase();
  return (
    normalized.length > 0 &&
    attachedHostToolsLower.has(normalized) &&
    !isCursorNativeCodingTool(normalized)
  );
}

function isStrictlyAttachedHostToolRestriction(
  restriction: HarnessPolicyRestriction,
  attachedHostToolsLower: ReadonlySet<string> | undefined
): boolean {
  if (restriction.scope.action !== "tool.call") {
    return false;
  }
  const { target } = restriction.scope;
  const check = (value: string): boolean =>
    attachedHostToolsLower === undefined
      ? isNonNativeToolCallTarget(value)
      : isAttachedHostToolTarget(value, attachedHostToolsLower);
  if (target.kind === "exact") {
    return check(target.value);
  }
  if (target.kind === "in") {
    return target.values.length > 0 && target.values.every(check);
  }
  return false;
}

export async function assertCursorPolicyEnforceable(
  context: HarnessPolicyPreflightContext
): Promise<void> {
  const profileToValidate =
    context.attachedHostTools === undefined
      ? {
          ...context.profile,
          disallowedTools: context.profile.disallowedTools.filter(
            (tool) => tool.trim().length === 0 || isCursorNativeCodingTool(tool)
          ),
        }
      : context.profile;
  resolveCursorPosture(profileToValidate, {
    ...(context.attachedHostTools === undefined
      ? {}
      : { attachedHostTools: context.attachedHostTools }),
    hasCallerApprovalHook: context.hasCallerApprovalHook,
  });
  const affecting = await context.restrictionsAffecting(
    CURSOR_UNENFORCEABLE_SCOPES
  );
  const attachedHostToolsLower =
    context.attachedHostTools === undefined
      ? undefined
      : new Set(
          context.attachedHostTools.map((tool) => tool.trim().toLowerCase())
        );
  for (const restriction of affecting) {
    if (
      !isStrictlyAttachedHostToolRestriction(
        restriction,
        attachedHostToolsLower
      )
    ) {
      throw new Error(
        `Cursor cannot enforce Authorization ${restriction.kind} restriction (${restriction.reason}) on native tools through @cursor/sdk. Remove this restriction or use Claude Code.`
      );
    }
  }
}
