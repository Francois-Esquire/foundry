import {
  type ApprovalHook,
  composeApprovalHooks,
  DEFAULT_ALLOWED_SKILL_TOOLS,
  type HarnessPermissionProfile,
  type RuntimeMode,
  resolveRuntimeMode,
} from "@foundry/agents/harness";

export const PLAIN_API_SUPPORTED_RUNTIME_MODES: readonly RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
];

const DEFER_AUTO_APPROVAL_HOOK: ApprovalHook = () => ({ decision: "defer" });

export function resolveSessionRuntimeMode(
  requested: RuntimeMode | undefined,
  ceiling: RuntimeMode | undefined,
  supported?: readonly RuntimeMode[]
): RuntimeMode | undefined {
  if (requested === undefined) {
    return undefined;
  }
  return resolveRuntimeMode({
    ...(ceiling === undefined ? {} : { ceiling }),
    requested,
    ...(supported === undefined ? {} : { supported }),
  });
}

export function withDefaultSkillTools(
  base: HarnessPermissionProfile,
  resolvedRuntimeMode: RuntimeMode | undefined
): HarnessPermissionProfile {
  const disallowed = new Set(base.disallowedTools);
  const allowed = new Set(base.allowedTools);
  for (const toolName of DEFAULT_ALLOWED_SKILL_TOOLS) {
    if (!disallowed.has(toolName)) {
      allowed.add(toolName);
    }
  }
  return {
    ...base,
    allowedTools: [...allowed],
    ...(resolvedRuntimeMode === undefined
      ? {}
      : { runtimeMode: resolvedRuntimeMode }),
  };
}

export function composeSessionApprovalHook(options: {
  readonly autoApprovalHook?: ApprovalHook;
  readonly callerHook?: ApprovalHook;
  readonly nativeAutoReview: boolean;
  readonly requestedRuntimeMode?: RuntimeMode;
}): ApprovalHook | undefined {
  const needsAutoGapFiller =
    options.requestedRuntimeMode === "auto" && !options.nativeAutoReview;
  if (!needsAutoGapFiller) {
    return options.callerHook;
  }
  const autoHook = options.autoApprovalHook ?? DEFER_AUTO_APPROVAL_HOOK;
  return options.callerHook
    ? composeApprovalHooks(options.callerHook, autoHook)
    : autoHook;
}
