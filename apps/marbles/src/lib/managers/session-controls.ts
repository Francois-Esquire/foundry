import {
  type AccessRequest,
  type Authorization,
  type ConstraintBound,
  capabilityToAccessRequest,
  covers,
  type Grant,
  type GrantId,
  matchesPrincipal,
  type Principal,
  type Restriction,
  type Scope,
  type ScopeMatcher,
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

function isUsableGrantForSession(grant: Grant, sessionId: string): boolean {
  if (grant.state !== "active") {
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
  sessionId: string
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
        !isUsableGrantForSession(parent, sessionId)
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

function witnessTarget(matcher: ScopeMatcher, fallback: string): string {
  switch (matcher.kind) {
    case "exact":
      return matcher.value;
    case "prefix":
      return matcher.value;
    case "in":
      return matcher.values[0] ?? fallback;
    default:
      return fallback;
  }
}

type WitnessAttributeValue = string | number | boolean | null;

function witnessConstraintValue(
  bound: ConstraintBound
): WitnessAttributeValue | undefined {
  switch (bound.op) {
    case "eq":
      return bound.value;
    case "in":
      return bound.values[0];
    case "range":
      return bound.min ?? bound.max ?? 0;
    case "prefix":
    case "domainSuffix":
    case "commandPrefix":
      return bound.value;
    default:
      return undefined;
  }
}

function witnessAttributesForGrant(
  scope: Scope,
  base?: Readonly<Record<string, WitnessAttributeValue>>
): Readonly<Record<string, WitnessAttributeValue>> | undefined {
  if (scope.constraints === undefined) {
    return base;
  }
  const merged: Record<string, WitnessAttributeValue> = { ...base };
  for (const [key, bound] of Object.entries(scope.constraints)) {
    if (merged[key] === undefined) {
      const value = witnessConstraintValue(bound);
      if (value !== undefined) {
        merged[key] = value;
      }
    }
  }
  return merged;
}

function hasPathExpiry(
  path: readonly GrantId[],
  grantMap: ReadonlyMap<GrantId, Grant>
): boolean {
  return path.some((id) => grantMap.get(id)?.expiresAt !== undefined);
}

async function isGrantPathActiveUnderClock(
  authorization: Authorization,
  grant: Grant,
  path: readonly GrantId[],
  grantMap: ReadonlyMap<GrantId, Grant>,
  principal: Principal,
  sessionId: string,
  appliesUnderRestrictionIds: ReadonlyMap<GrantId, ReadonlySet<string>>
): Promise<boolean> {
  if (!hasPathExpiry(path, grantMap)) {
    return true;
  }
  if (grant.scope.constraintsDigest !== undefined) {
    return true;
  }
  const relevantRestrictionIds = new Set<string>();
  for (const id of path) {
    const ids = appliesUnderRestrictionIds.get(id);
    if (ids) {
      for (const restrictionId of ids) {
        relevantRestrictionIds.add(restrictionId);
      }
    }
  }
  if (relevantRestrictionIds.size === 0) {
    return false;
  }
  const attributes = witnessAttributesForGrant(grant.scope, {
    source: "harness",
  });
  const decision = await authorization.check({
    action: grant.scope.action,
    ...(attributes === undefined ? {} : { attributes }),
    principal,
    sessionId,
    target: witnessTarget(grant.scope.target, "shell"),
  });
  if (decision.kind === "allow") {
    return decision.grantPath.includes(grant.id);
  }
  return (
    decision.restrictionId !== undefined &&
    relevantRestrictionIds.has(decision.restrictionId)
  );
}

async function collectReachableGrantIds(
  authorization: Authorization,
  principal: Principal,
  sessionId: string,
  restrictions: readonly PolicyRestriction[]
): Promise<ReadonlySet<GrantId>> {
  const appliesUnderRestrictionIds = new Map<GrantId, Set<string>>();
  for (const restriction of restrictions) {
    if (
      restriction.appliesUnder !== undefined &&
      "id" in restriction &&
      typeof restriction.id === "string"
    ) {
      const existing =
        appliesUnderRestrictionIds.get(restriction.appliesUnder) ?? new Set();
      existing.add(restriction.id);
      appliesUnderRestrictionIds.set(restriction.appliesUnder, existing);
    }
  }
  const activeGrants = await authorization.listGrants({ state: "active" });
  const grantMap = new Map(activeGrants.map((grant) => [grant.id, grant]));
  const reachable = new Set<GrantId>();
  for (const grant of activeGrants) {
    if (
      !(
        isUsableGrantForSession(grant, sessionId) &&
        matchesPrincipal(grant.holder, principal, "allow")
      )
    ) {
      continue;
    }
    const path = collectValidAncestorPath(grant, grantMap, sessionId);
    if (path === null) {
      continue;
    }
    if (
      !(await isGrantPathActiveUnderClock(
        authorization,
        grant,
        path,
        grantMap,
        principal,
        sessionId,
        appliesUnderRestrictionIds
      ))
    ) {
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
          options.sessionId,
          effectiveRestrictions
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
