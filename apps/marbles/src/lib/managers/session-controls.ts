import {
  type AccessRequest,
  type Authorization,
  capabilityToAccessRequest,
  covers,
  matchesPrincipal,
  type Restriction,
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
const CODEX_PROFILE_WRITE_TOOLS = ["Edit", "Write", "fileChange"] as const;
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

interface CodexPolicyCheckOptions {
  readonly agentId: string;
  readonly authorization: Authorization;
  readonly hasCallerApprovalHook: boolean;
  readonly principalAttributes?: HarnessAuthoritySettings["principalAttributes"];
  readonly profile: HarnessPermissionProfile;
  readonly sessionId: string;
}

function codexNativeRequests(
  options: CodexPolicyCheckOptions,
  tools: readonly string[]
): readonly AccessRequest[] {
  return tools.map((tool) =>
    capabilityToAccessRequest({
      agentId: options.agentId,
      capability: { kind: "tool.call", source: "harness", tool },
      ...(options.principalAttributes === undefined
        ? {}
        : { principalAttributes: options.principalAttributes }),
      sessionId: options.sessionId,
    })
  );
}

function restrictionMatchesAny(
  restriction: Restriction,
  requests: readonly AccessRequest[]
): boolean {
  return requests.some((request) => {
    if (
      restriction.holder !== undefined &&
      !matchesPrincipal(restriction.holder, request.principal, "restrictive")
    ) {
      return false;
    }
    return covers(restriction.scope, request, "restrictive");
  });
}

async function assertCodexPolicyEnforceable(
  options: CodexPolicyCheckOptions
): Promise<void> {
  const routesApprovalsNatively =
    options.profile.runtimeMode === "full-access" ||
    options.profile.runtimeMode === "auto";
  if (routesApprovalsNatively && options.hasCallerApprovalHook) {
    throw new Error(
      `Codex runtime mode "${options.profile.runtimeMode}" routes built-in approvals natively and cannot enforce a caller approvalHook. Use "approval-required" or omit approvalHook.`
    );
  }
  const hasDisallowedWrite = options.profile.disallowedTools.some((tool) =>
    (CODEX_PROFILE_WRITE_TOOLS as readonly string[]).includes(tool)
  );
  if (routesApprovalsNatively && hasDisallowedWrite) {
    throw new Error(
      `Codex runtime mode "${options.profile.runtimeMode}" routes built-in approvals natively and cannot enforce disallowed write tools. Use "approval-required", "auto-accept-edits", or Claude Code.`
    );
  }
  const restrictions = await options.authorization.listRestrictions();
  const enforcesReadOnly =
    !routesApprovalsNatively &&
    (options.profile.runtimeMode === "approval-required" || hasDisallowedWrite);
  const commandRequests = codexNativeRequests(options, CODEX_COMMAND_TOOLS);
  const writeRequests = codexNativeRequests(options, CODEX_WRITE_TOOLS);
  for (const restriction of restrictions) {
    if (
      restriction.kind !== "deny" &&
      restriction.kind !== "require-direct-grant"
    ) {
      continue;
    }
    if (restrictionMatchesAny(restriction, commandRequests)) {
      throw new Error(
        `Codex cannot enforce Authorization ${restriction.kind} restriction (${restriction.reason}) on built-in commands through app-server. Remove this restriction or use Claude Code.`
      );
    }
    if (
      !enforcesReadOnly &&
      restrictionMatchesAny(restriction, writeRequests)
    ) {
      throw new Error(
        `Codex cannot enforce Authorization ${restriction.kind} restriction (${restriction.reason}) on built-in write tools under the current posture. Include write tools in disallowedTools or use Claude Code.`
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
