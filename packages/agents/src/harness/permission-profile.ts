import type {
  AddRestrictionInput,
  Authorization,
  ConstraintBound,
  IssueGrantInput,
  Principal,
  PrincipalMatcher,
  RestrictionId,
  Scope,
} from "@foundry/authorization";
import {
  AuthorizationDeniedError,
  restrictionId,
} from "@foundry/authorization";
import type { HarnessPermissionProfile } from "@foundry/core/agents";
import { validateHarnessProfile } from "@foundry/core/agents";
import {
  AGENT_SUBJECT_NAMESPACE,
  agentPrincipal,
  agentPrincipalMatcher,
  HOST_APPROVER,
} from "../authorization/authorization";

const WILDCARD = /\*+/gu;
const defaultSkillToolLists = new WeakSet<readonly string[]>();
const reconcileQueues = new WeakMap<
  Authorization,
  Map<string, Promise<void>>
>();

function serializeReconciliation<T>(
  authorization: Authorization,
  key: string,
  run: () => Promise<T>
): Promise<T> {
  let byKey = reconcileQueues.get(authorization);
  if (!byKey) {
    byKey = new Map();
    reconcileQueues.set(authorization, byKey);
  }
  const result = (byKey.get(key) ?? Promise.resolve()).then(run, run);
  const tail = result.then(
    () => undefined,
    () => undefined
  );
  byKey.set(key, tail);
  tail.finally(() => {
    if (byKey.get(key) === tail) {
      byKey.delete(key);
    }
  });
  return result;
}

export const DEFAULT_ALLOWED_SKILL_TOOLS = [
  "list_skills",
  "load_skill",
] as const;

export function createDefaultHarnessProfile(
  overrides: Partial<HarnessPermissionProfile> = {}
): HarnessPermissionProfile {
  const allowedTools =
    overrides.allowedTools ?? Object.freeze([...DEFAULT_ALLOWED_SKILL_TOOLS]);
  if (overrides.allowedTools === undefined) {
    defaultSkillToolLists.add(allowedTools);
  }
  const profile: HarnessPermissionProfile = {
    disallowedTools: [],
    maxSteps: 20,
    mode: "attended",
    unresolved: "ask",
    ...overrides,
    allowedTools,
  };
  validateHarnessProfile(profile);
  return profile;
}

export interface CompileHarnessProfileOptions {
  readonly agentGeneration?: number;
  readonly agentId: string;
  readonly requestedBy?: Principal;
  readonly sessionId: string;
}

export interface CompiledHarnessProfile {
  readonly grants: readonly IssueGrantInput[];
  readonly restrictions: readonly AddRestrictionInput[];
}

export function compileHarnessRule(rule: string): Scope {
  const opening = rule.indexOf("(");
  const target = {
    kind: "exact" as const,
    value: (opening < 0 ? rule : rule.slice(0, opening)).toLowerCase(),
  };
  if (opening < 0) {
    return { action: "tool.call", target };
  }
  if (!rule.endsWith(")")) {
    throw new Error(`Invalid harness permission rule: ${rule}`);
  }
  const pattern = rule.slice(opening + 1, -1);
  let bound: ConstraintBound;
  if (pattern.endsWith(":*")) {
    bound = { op: "commandPrefix", value: pattern.slice(0, -2) };
  } else if (pattern.endsWith("*")) {
    if (pattern.slice(0, -1).includes("*")) {
      throw new Error(
        "Harness command rules support only a trailing wildcard."
      );
    }
    bound = {
      op: "commandPrefix",
      value: pattern.replace(WILDCARD, "").trimEnd(),
    };
  } else {
    bound = { op: "eq", value: pattern };
  }
  return { action: "tool.call", constraints: { command: bound }, target };
}

const keyPrefixOf = (o: {
  readonly agentGeneration?: number;
  readonly agentId: string;
  readonly sessionId: string;
}): string =>
  `harness-profile:${o.sessionId}:${o.agentId}:${o.agentGeneration ?? ""}`;

export const harnessProfileDenyPrefix = (options: {
  readonly agentGeneration?: number;
  readonly agentId: string;
  readonly sessionId: string;
}): string => `${keyPrefixOf(options)}:deny:`;

export function compileHarnessProfile(
  profile: HarnessPermissionProfile,
  options: CompileHarnessProfileOptions
): CompiledHarnessProfile {
  validateHarnessProfile(profile);
  const holder = agentPrincipalMatcher(
    options.agentId,
    options.agentGeneration
  );
  const requestedBy =
    options.requestedBy ??
    agentPrincipal(options.agentId, options.agentGeneration);
  const restrictionHolder: PrincipalMatcher = {
    attributes: {
      agentId: { op: "eq", value: options.agentId },
      sessionId: { op: "eq", value: options.sessionId },
      ...(options.agentGeneration === undefined
        ? {}
        : { agentGeneration: { op: "eq", value: options.agentGeneration } }),
    },
    kind: "match",
    principalKind: AGENT_SUBJECT_NAMESPACE,
  };
  const keyPrefix = keyPrefixOf(options);
  const restrictions: AddRestrictionInput[] = profile.disallowedTools.map(
    (rule, index) => ({
      holder: restrictionHolder,
      id: restrictionId(`${keyPrefix}:deny:${index}:${rule}`),
      kind: "deny",
      reason: "Denied by harness profile.",
      scope: compileHarnessRule(rule),
    })
  );
  const scopedSkillDefaults = defaultSkillToolLists.has(profile.allowedTools);
  const grants: IssueGrantInput[] = profile.allowedTools.map((rule, index) => {
    const baseScope = compileHarnessRule(rule);
    return {
      canDelegate: true,
      holder,
      issuanceKey: `${keyPrefix}:allow:${scopedSkillDefaults ? "skill:" : ""}${index}:${rule}`,
      issuer: HOST_APPROVER,
      reason: `Allowed by harness profile rule "${rule}".`,
      requestedBy,
      scope: scopedSkillDefaults
        ? {
            ...baseScope,
            constraints: {
              ...baseScope.constraints,
              source: { op: "eq", value: "skill" },
            },
          }
        : baseScope,
      sessionId: options.sessionId,
    };
  });
  return { grants, restrictions };
}

async function reconcileProfileRestrictions(
  authorization: Authorization,
  restrictions: readonly AddRestrictionInput[],
  denyPrefix: string
): Promise<readonly RestrictionId[]> {
  const desired = new Set(
    restrictions.flatMap((r) => (r.id === undefined ? [] : [r.id]))
  );
  const existing = await authorization.listRestrictions();
  const existingIds = new Set(existing.map((r) => r.id));
  for (const r of existing) {
    if (r.id.startsWith(denyPrefix) && !desired.has(r.id)) {
      await authorization.liftRestriction(r.id);
    }
  }
  const restrictionIds: RestrictionId[] = [];
  for (const input of restrictions) {
    if (input.id !== undefined) {
      restrictionIds.push(input.id);
      if (existingIds.has(input.id)) {
        continue;
      }
    }
    await authorization.restrict(input);
  }
  return restrictionIds;
}

const PROFILE_UPDATE_REVOKE_REASON = "Harness profile updated.";
const PROFILE_DUPLICATE_REVOKE_REASON = "Harness profile duplicate grant.";

interface ScopeGrantStatus {
  readonly at: number;
  readonly revokedReason?: string;
  readonly state: string;
}

function recordLatestScopeState(
  latestByScope: Map<string, ScopeGrantStatus>,
  key: string,
  next: ScopeGrantStatus
): void {
  const prev = latestByScope.get(key);
  if (prev === undefined || next.at >= prev.at) {
    latestByScope.set(key, next);
  }
}

async function pruneStaleProfileGrants(
  authorization: Authorization,
  sessionId: string,
  allowPrefix: string,
  desiredByScope: ReadonlyMap<string, IssueGrantInput>
): Promise<{
  readonly externallyRevoked: Set<string>;
  readonly kept: Set<string>;
  readonly usedKeys: Set<string>;
}> {
  const usedKeys = new Set<string>();
  const kept = new Set<string>();
  const latestByScope = new Map<string, ScopeGrantStatus>();
  for (const grant of await authorization.listGrants({ sessionId })) {
    if (grant.issuanceKey !== undefined) {
      usedKeys.add(grant.issuanceKey);
    }
    if (!grant.issuanceKey?.startsWith(allowPrefix)) {
      continue;
    }
    const key = JSON.stringify(grant.scope);
    if (grant.state !== "active") {
      if (grant.revokedReason !== PROFILE_DUPLICATE_REVOKE_REASON) {
        recordLatestScopeState(latestByScope, key, {
          at: grant.revokedAt ?? grant.updatedAt,
          revokedReason: grant.revokedReason,
          state: grant.state,
        });
      }
      continue;
    }
    if (!desiredByScope.has(key)) {
      await authorization.revoke(
        { grantId: grant.id, kind: "grant" },
        PROFILE_UPDATE_REVOKE_REASON
      );
      recordLatestScopeState(latestByScope, key, {
        at: authorization.now(),
        revokedReason: PROFILE_UPDATE_REVOKE_REASON,
        state: "revoked",
      });
    } else if (kept.has(key)) {
      await authorization.revoke(
        { grantId: grant.id, kind: "grant" },
        PROFILE_DUPLICATE_REVOKE_REASON
      );
    } else {
      kept.add(key);
      latestByScope.set(key, { at: grant.createdAt, state: "active" });
    }
  }
  const externallyRevoked = new Set<string>();
  for (const [key, latest] of latestByScope) {
    if (
      latest.state === "revoked" &&
      latest.revokedReason !== PROFILE_UPDATE_REVOKE_REASON
    ) {
      externallyRevoked.add(key);
    }
  }
  return { externallyRevoked, kept, usedKeys };
}

async function reconcileProfileGrants(
  authorization: Authorization,
  grants: readonly IssueGrantInput[],
  sessionId: string,
  allowPrefix: string,
  includeGrants: boolean
): Promise<void> {
  const desiredByScope = new Map<string, IssueGrantInput>();
  if (includeGrants) {
    for (const input of grants) {
      const key = JSON.stringify(input.scope);
      if (!desiredByScope.has(key)) {
        desiredByScope.set(key, input);
      }
    }
  }
  const { externallyRevoked, kept, usedKeys } = await pruneStaleProfileGrants(
    authorization,
    sessionId,
    allowPrefix,
    desiredByScope
  );
  for (const [key, input] of desiredByScope) {
    if (kept.has(key) || externallyRevoked.has(key)) {
      continue;
    }
    const issuanceKey =
      input.issuanceKey !== undefined && usedKeys.has(input.issuanceKey)
        ? `${input.issuanceKey}:${crypto.randomUUID()}`
        : input.issuanceKey;
    try {
      await authorization.grant({
        ...input,
        ...(issuanceKey === undefined ? {} : { issuanceKey }),
      });
    } catch (error) {
      if (!(error instanceof AuthorizationDeniedError)) {
        throw error;
      }
    }
  }
}

export function applyHarnessProfile(
  authorization: Authorization,
  profile: HarnessPermissionProfile,
  options: CompileHarnessProfileOptions & { readonly includeGrants?: boolean }
): Promise<{ readonly restrictionIds: readonly RestrictionId[] }> {
  const compiled = compileHarnessProfile(profile, options);
  const keyPrefix = keyPrefixOf(options);
  return serializeReconciliation(authorization, keyPrefix, async () => {
    const restrictionIds = await reconcileProfileRestrictions(
      authorization,
      compiled.restrictions,
      harnessProfileDenyPrefix(options)
    );
    await reconcileProfileGrants(
      authorization,
      compiled.grants,
      options.sessionId,
      `${keyPrefix}:allow:`,
      options.includeGrants !== false
    );
    return { restrictionIds };
  });
}
