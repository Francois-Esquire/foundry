import {
  type AccessRequest,
  type Authorization,
  capabilityToAccessRequest,
  covers,
  type Grant,
  type GrantId,
  matchesPrincipal,
  type Principal,
  type Restriction,
} from "@foundry/agents/authorization";
import {
  type ApprovalHook,
  compileHarnessProfile,
  composeApprovalHooks,
  DEFAULT_ALLOWED_SKILL_TOOLS,
  type HarnessAuthoritySettings,
  type HarnessPermissionProfile,
  type HarnessTurnDriver,
  type RuntimeMode,
  resolveRuntimeMode,
} from "@foundry/agents/harness";
import {
  CURSOR_NATIVE_CODING_TOOLS,
  isCursorNativeCodingTool,
  resolveCursorPosture,
} from "@foundry/models/drivers/cursor";

export const PLAIN_API_SUPPORTED_RUNTIME_MODES: readonly RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
];

const DEFER_AUTO_APPROVAL_HOOK: ApprovalHook = () => ({ decision: "defer" });
const CODEX_PROFILE_WRITE_TOOLS = ["Edit", "Write", "fileChange"] as const;
const CODEX_COMMAND_TOOLS = ["Bash", "shell"] as const;
const CODEX_WRITE_TOOLS = ["Edit", "Write", "fileChange"] as const;
const CODEX_EDIT_TOOLS = ["Edit"] as const;
const HERMES_NATIVE_CODING_TOOLS = [
  "terminal",
  "process",
  "execute_code",
  "read_file",
  "write_file",
  "patch",
  "search_files",
  "Bash",
  "shell",
  "Edit",
  "Write",
  "Read",
  "Glob",
  "Grep",
] as const;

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
  readonly agentGeneration?: number;
  readonly agentId: string;
  readonly attachedHostTools?: readonly string[];
  readonly authorization: Authorization;
  readonly hasCallerApprovalHook: boolean;
  readonly principalAttributes?: HarnessAuthoritySettings["principalAttributes"];
  readonly profile: HarnessPermissionProfile;
  readonly sessionId: string;
}

type PolicyRestriction = Pick<
  Restriction,
  "appliesUnder" | "holder" | "kind" | "reason" | "scope"
> & { readonly id?: string };

function codexNativeRequests(
  options: CodexPolicyCheckOptions,
  tools: readonly string[]
): readonly AccessRequest[] {
  return tools.map((tool) =>
    capabilityToAccessRequest({
      ...(options.agentGeneration === undefined
        ? {}
        : { agentGeneration: options.agentGeneration }),
      agentId: options.agentId,
      capability: { kind: "tool.call", source: "harness", tool },
      ...(options.principalAttributes === undefined
        ? {}
        : { principalAttributes: options.principalAttributes }),
      sessionId: options.sessionId,
    })
  );
}

function isUsableGrantForSession(
  grant: Grant,
  sessionId: string,
  now: number
): boolean {
  if (grant.state !== "active") {
    return false;
  }
  if (grant.expiresAt !== undefined && grant.expiresAt <= now) {
    return false;
  }
  if (grant.usesRemaining !== undefined && grant.usesRemaining <= 0) {
    return false;
  }
  return grant.sessionId === undefined || grant.sessionId === sessionId;
}

function collectValidAncestorPath(
  grant: Grant,
  grantMap: ReadonlyMap<GrantId, Grant>,
  sessionId: string,
  now: number
): readonly GrantId[] | null {
  const ordered: GrantId[] = [grant.id];
  const visited = new Set<GrantId>(ordered);
  const visiting = new Set<GrantId>(ordered);

  const walk = (ids: readonly GrantId[]): boolean => {
    for (const id of ids) {
      if (visiting.has(id)) {
        return false;
      }
      if (visited.has(id)) {
        continue;
      }
      const parent = grantMap.get(id);
      if (
        parent === undefined ||
        !parent.canDelegate ||
        !isUsableGrantForSession(parent, sessionId, now)
      ) {
        return false;
      }
      visiting.add(id);
      visited.add(id);
      ordered.push(id);
      if (!walk(parent.parentIds)) {
        return false;
      }
      visiting.delete(id);
    }
    return true;
  };

  return walk(grant.parentIds) ? ordered : null;
}

async function collectReachableGrantIds(
  authorization: Authorization,
  principal: Principal,
  sessionId: string
): Promise<ReadonlySet<GrantId>> {
  const now = authorization.now();
  const activeGrants = await authorization.listGrants({ state: "active" });
  const grantMap = new Map(activeGrants.map((grant) => [grant.id, grant]));
  const reachable = new Set<GrantId>();
  for (const grant of activeGrants) {
    if (
      !(
        isUsableGrantForSession(grant, sessionId, now) &&
        matchesPrincipal(grant.holder, principal, "allow")
      )
    ) {
      continue;
    }
    const path = collectValidAncestorPath(grant, grantMap, sessionId, now);
    if (path === null) {
      continue;
    }
    for (const id of path) {
      reachable.add(id);
    }
  }
  return reachable;
}

function restrictionMatchesAny(
  restriction: PolicyRestriction,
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

async function loadEffectiveCodexRestrictions(
  options: CodexPolicyCheckOptions
): Promise<readonly PolicyRestriction[]> {
  const denyPrefix = `harness-profile:${options.sessionId}:${options.agentId}:${options.agentGeneration ?? ""}:deny:`;
  const persistedRestrictions = (
    await options.authorization.listRestrictions()
  ).filter((restriction) => !restriction.id.startsWith(denyPrefix));
  const compiledProfileRestrictions = compileHarnessProfile(options.profile, {
    ...(options.agentGeneration === undefined
      ? {}
      : { agentGeneration: options.agentGeneration }),
    agentId: options.agentId,
    sessionId: options.sessionId,
  }).restrictions;
  return [...persistedRestrictions, ...compiledProfileRestrictions];
}

function isEnforcedCodexRestriction(
  restriction: PolicyRestriction,
  reachableGrantIds: ReadonlySet<GrantId> | undefined
): boolean {
  if (
    restriction.kind !== "deny" &&
    restriction.kind !== "require-direct-grant"
  ) {
    return false;
  }
  return (
    restriction.appliesUnder === undefined ||
    reachableGrantIds?.has(restriction.appliesUnder) === true
  );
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
  const effectiveRestrictions = await loadEffectiveCodexRestrictions(options);
  const enforcesAllWriteBans = !routesApprovalsNatively && hasDisallowedWrite;
  const promptsFileChangesAsEdit =
    !routesApprovalsNatively &&
    options.profile.runtimeMode === "approval-required";
  const commandRequests = codexNativeRequests(options, CODEX_COMMAND_TOOLS);
  const writeRequests = codexNativeRequests(options, CODEX_WRITE_TOOLS);
  const editRequests = codexNativeRequests(options, CODEX_EDIT_TOOLS);
  const needsGrantPaths = effectiveRestrictions.some(
    (restriction) =>
      (restriction.kind === "deny" ||
        restriction.kind === "require-direct-grant") &&
      restriction.appliesUnder !== undefined
  );
  const reachableGrantIds =
    needsGrantPaths && commandRequests[0] !== undefined
      ? await collectReachableGrantIds(
          options.authorization,
          commandRequests[0].principal,
          options.sessionId
        )
      : undefined;
  for (const restriction of effectiveRestrictions) {
    if (!isEnforcedCodexRestriction(restriction, reachableGrantIds)) {
      continue;
    }
    if (restrictionMatchesAny(restriction, commandRequests)) {
      throw new Error(
        `Codex cannot enforce Authorization ${restriction.kind} restriction (${restriction.reason}) on built-in commands through app-server. Remove this restriction or use Claude Code.`
      );
    }
    const writeBlocked =
      !enforcesAllWriteBans &&
      restrictionMatchesAny(restriction, writeRequests) &&
      !(
        promptsFileChangesAsEdit &&
        restrictionMatchesAny(restriction, editRequests)
      );
    if (writeBlocked) {
      throw new Error(
        `Codex cannot enforce Authorization ${restriction.kind} restriction (${restriction.reason}) on built-in write tools under the current posture. Include write tools in disallowedTools or use Claude Code.`
      );
    }
  }
}

async function assertHermesPolicyEnforceable(
  options: CodexPolicyCheckOptions
): Promise<void> {
  if (options.hasCallerApprovalHook) {
    throw new Error(
      "Hermes ACP only prompts on dangerous terminal commands and cannot enforce a caller approvalHook on built-in coding tools. Omit approvalHook or use Claude Code."
    );
  }
  const effectiveRestrictions = await loadEffectiveCodexRestrictions(options);
  const nativeRequests = codexNativeRequests(
    options,
    HERMES_NATIVE_CODING_TOOLS
  );
  const needsGrantPaths = effectiveRestrictions.some(
    (restriction) =>
      (restriction.kind === "deny" ||
        restriction.kind === "require-direct-grant") &&
      restriction.appliesUnder !== undefined
  );
  const reachableGrantIds =
    needsGrantPaths && nativeRequests[0] !== undefined
      ? await collectReachableGrantIds(
          options.authorization,
          nativeRequests[0].principal,
          options.sessionId
        )
      : undefined;
  for (const restriction of effectiveRestrictions) {
    if (!isEnforcedCodexRestriction(restriction, reachableGrantIds)) {
      continue;
    }
    if (restrictionMatchesAny(restriction, nativeRequests)) {
      throw new Error(
        `Hermes ACP cannot enforce Authorization ${restriction.kind} restriction (${restriction.reason}) on built-in coding tools. Remove this restriction or use Claude Code.`
      );
    }
  }
}

const CURSOR_UNENFORCEABLE_ACTIONS = new Set([
  "*",
  "fs.read",
  "mcp.tool",
  "tool.call",
  "web.fetch",
]);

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
  restriction: PolicyRestriction,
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

async function assertCursorPolicyEnforceable(
  options: CodexPolicyCheckOptions
): Promise<void> {
  const profileToValidate =
    options.attachedHostTools === undefined
      ? {
          ...options.profile,
          disallowedTools: options.profile.disallowedTools.filter(
            (tool) => tool.trim().length === 0 || isCursorNativeCodingTool(tool)
          ),
        }
      : options.profile;
  resolveCursorPosture(profileToValidate, {
    ...(options.attachedHostTools === undefined
      ? {}
      : { attachedHostTools: options.attachedHostTools }),
    hasCallerApprovalHook: options.hasCallerApprovalHook,
  });
  const effectiveRestrictions = await loadEffectiveCodexRestrictions(options);
  const nativeRequests = codexNativeRequests(
    options,
    CURSOR_NATIVE_CODING_TOOLS
  );
  const principal = nativeRequests[0]?.principal;
  const needsGrantPaths = effectiveRestrictions.some(
    (restriction) =>
      (restriction.kind === "deny" ||
        restriction.kind === "require-direct-grant") &&
      restriction.appliesUnder !== undefined
  );
  const reachableGrantIds =
    needsGrantPaths && principal !== undefined
      ? await collectReachableGrantIds(
          options.authorization,
          principal,
          options.sessionId
        )
      : undefined;
  const attachedHostToolsLower =
    options.attachedHostTools === undefined
      ? undefined
      : new Set(
          options.attachedHostTools.map((tool) => tool.trim().toLowerCase())
        );
  for (const restriction of effectiveRestrictions) {
    if (!isEnforcedCodexRestriction(restriction, reachableGrantIds)) {
      continue;
    }
    if (
      principal !== undefined &&
      restriction.holder !== undefined &&
      !matchesPrincipal(restriction.holder, principal, "restrictive")
    ) {
      continue;
    }
    const touchesNativeScope =
      restrictionMatchesAny(restriction, nativeRequests) ||
      (CURSOR_UNENFORCEABLE_ACTIONS.has(restriction.scope.action) &&
        !isStrictlyAttachedHostToolRestriction(
          restriction,
          attachedHostToolsLower
        ));
    if (touchesNativeScope) {
      throw new Error(
        `Cursor cannot enforce Authorization ${restriction.kind} restriction (${restriction.reason}) on native tools through @cursor/sdk. Remove this restriction or use Claude Code.`
      );
    }
  }
}

export async function guardCodexDriverPolicy(
  harness: string,
  driver: HarnessTurnDriver,
  options: CodexPolicyCheckOptions
): Promise<HarnessTurnDriver> {
  let check:
    | ((nextOptions: CodexPolicyCheckOptions) => Promise<void>)
    | undefined;
  if (harness === "codex") {
    check = assertCodexPolicyEnforceable;
  } else if (harness === "cursor") {
    check = assertCursorPolicyEnforceable;
  } else if (
    harness === "hermes" &&
    driver.capabilities.nativeCodingTools !== false
  ) {
    check = assertHermesPolicyEnforceable;
  }
  if (check === undefined) {
    return driver;
  }
  const assertEnforceable = check;
  await assertEnforceable(options);
  const methods = new Map<PropertyKey, unknown>();
  const guardedRun: HarnessTurnDriver["run"] = async (run) => {
    await assertEnforceable({
      ...options,
      attachedHostTools: run.tools ? Object.keys(run.tools) : [],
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
