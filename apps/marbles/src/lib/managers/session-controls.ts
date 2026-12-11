import {
  type Authorization,
  agentPrincipal,
  matchesPrincipal,
  type ScopeMatcher,
} from "@foundry/agents/authorization";
import {
  type ApprovalHook,
  composeApprovalHooks,
  DEFAULT_ALLOWED_SKILL_TOOLS,
  type HarnessAuthoritySettings,
  type HarnessPermissionProfile,
  type HarnessTurnDriver,
  type RuntimeMode,
  resolveRuntimeMode,
} from "@foundry/agents/harness";

export const PLAIN_API_SUPPORTED_RUNTIME_MODES: readonly RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
];

const DEFER_AUTO_APPROVAL_HOOK: ApprovalHook = () => ({ decision: "defer" });
const CODEX_COMMAND_TOOLS = ["Bash", "shell"] as const;
const CODEX_WRITE_TOOLS = ["Edit", "Write", "fileChange"] as const;

export function resolveSessionRuntimeMode(
  requested: RuntimeMode | undefined,
  ceiling: RuntimeMode | undefined,
  supported?: readonly RuntimeMode[]
): RuntimeMode | undefined {
  if (requested === undefined && ceiling === undefined) {
    return undefined;
  }
  return resolveRuntimeMode({
    ...(ceiling === undefined ? {} : { ceiling }),
    ...(requested === undefined ? {} : { requested }),
    ...(supported === undefined ? {} : { supported }),
  });
}

export function withDefaultSkillTools(
  base: HarnessPermissionProfile,
  resolvedRuntimeMode: RuntimeMode | undefined
): HarnessPermissionProfile {
  const disallowed = new Set(base.disallowedTools);
  const allowed = new Set(base.allowedTools);
  let changed = false;
  for (const toolName of DEFAULT_ALLOWED_SKILL_TOOLS) {
    if (!(disallowed.has(toolName) || allowed.has(toolName))) {
      allowed.add(toolName);
      changed = true;
    }
  }
  return {
    ...base,
    ...(changed ? { allowedTools: [...allowed] } : {}),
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

function targetMatchesTools(
  target: ScopeMatcher,
  tools: readonly string[]
): boolean {
  if (target.kind === "any") {
    return true;
  }
  if (target.kind === "exact") {
    return tools.includes(target.value);
  }
  if (target.kind === "in") {
    return target.values.some((value) => tools.includes(value));
  }
  return tools.some(
    (tool) => tool.startsWith(target.value) || target.value.startsWith(tool)
  );
}

interface CodexPolicyCheckOptions {
  readonly agentId: string;
  readonly authorization: Authorization;
  readonly hasCallerApprovalHook: boolean;
  readonly principalAttributes?: HarnessAuthoritySettings["principalAttributes"];
  readonly profile: HarnessPermissionProfile;
}

async function assertCodexPolicyEnforceable(
  options: CodexPolicyCheckOptions
): Promise<void> {
  if (
    (options.profile.runtimeMode === "full-access" ||
      options.profile.runtimeMode === "auto") &&
    options.hasCallerApprovalHook
  ) {
    throw new Error(
      `Codex runtime mode "${options.profile.runtimeMode}" routes built-in approvals natively and cannot enforce a caller approvalHook. Use "approval-required" or omit approvalHook.`
    );
  }
  const restrictions = await options.authorization.listRestrictions();
  const principal = agentPrincipal(
    options.agentId,
    undefined,
    options.principalAttributes
  );
  const enforcesReadOnly =
    options.profile.runtimeMode !== "full-access" &&
    options.profile.disallowedTools.some((tool) =>
      (CODEX_WRITE_TOOLS as readonly string[]).includes(tool)
    );
  for (const restriction of restrictions) {
    if (restriction.kind !== "deny") {
      continue;
    }
    if (
      restriction.holder !== undefined &&
      !matchesPrincipal(restriction.holder, principal)
    ) {
      continue;
    }
    if (
      restriction.scope.action !== "tool.call" &&
      restriction.scope.action !== "*"
    ) {
      continue;
    }
    if (targetMatchesTools(restriction.scope.target, CODEX_COMMAND_TOOLS)) {
      throw new Error(
        `Codex cannot enforce Authorization deny restriction (${restriction.reason}) on built-in commands through app-server. Remove this restriction or use Claude Code.`
      );
    }
    if (
      !enforcesReadOnly &&
      targetMatchesTools(restriction.scope.target, CODEX_WRITE_TOOLS)
    ) {
      throw new Error(
        `Codex cannot enforce Authorization deny restriction (${restriction.reason}) on built-in write tools under the current posture. Include write tools in disallowedTools or use Claude Code.`
      );
    }
  }
}

export async function guardCodexDriverPolicy(
  harness: string,
  driver: HarnessTurnDriver,
  options: CodexPolicyCheckOptions
): Promise<HarnessTurnDriver> {
  if (harness !== "codex") {
    return driver;
  }
  await assertCodexPolicyEnforceable(options);
  const methods = new Map<PropertyKey, unknown>();
  const guardedRun: HarnessTurnDriver["run"] = async (run) => {
    await assertCodexPolicyEnforceable({
      ...options,
      profile: run.profile,
    });
    return await driver.run(run);
  };
  return new Proxy(Object.create(null) as HarnessTurnDriver, {
    get: (_, name) => {
      if (name === "run") {
        return guardedRun;
      }
      const value = Reflect.get(driver, name, driver);
      if (typeof value !== "function") {
        return value;
      }
      if (!methods.has(name)) {
        methods.set(name, value.bind(driver));
      }
      return methods.get(name);
    },
    getOwnPropertyDescriptor: (_, name) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(driver, name);
      if (!descriptor) {
        return;
      }
      if (name === "run") {
        return { ...descriptor, configurable: true, value: guardedRun };
      }
      return { ...descriptor, configurable: true };
    },
    getPrototypeOf: () => Reflect.getPrototypeOf(driver),
    has: (_, name) => Reflect.has(driver, name),
    ownKeys: () => Reflect.ownKeys(driver),
    set: (_, name, value) => Reflect.set(driver, name, value, driver),
  });
}
