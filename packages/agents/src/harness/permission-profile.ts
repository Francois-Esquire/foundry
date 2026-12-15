import type {
  AddRestrictionInput,
  Authorization,
  ConstraintBound,
  Grant,
  IssueGrantInput,
  Principal,
  PrincipalMatcher,
  Restriction,
  RestrictionId,
  Scope,
} from "@foundry/authorization";
import {
  AuthorizationDeniedError,
  restrictionId,
} from "@foundry/authorization";
import type { HarnessPermissionProfile } from "@foundry/core/agents";
import { validateHarnessProfile } from "@foundry/core/agents";
import { canonicalizeJson } from "@foundry/lib/json";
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
    const prefix = pattern.slice(0, -2).trimEnd();
    if (prefix.includes("*")) {
      throw new Error(
        "Harness command rules support only a trailing wildcard."
      );
    }
    if (prefix.trim().length === 0) {
      throw new Error(`Invalid harness permission rule: ${rule}`);
    }
    bound = { op: "commandPrefix", value: prefix };
  } else if (pattern.endsWith("*")) {
    if (pattern.slice(0, -1).includes("*")) {
      throw new Error(
        "Harness command rules support only a trailing wildcard."
      );
    }
    const prefix = pattern.replace(WILDCARD, "").trimEnd();
    if (prefix.trim().length === 0) {
      throw new Error(`Invalid harness permission rule: ${rule}`);
    }
    bound = {
      op: "commandPrefix",
      value: prefix,
    };
  } else {
    bound = { op: "eq", value: pattern };
  }
  return { action: "tool.call", constraints: { command: bound }, target };
}

function appendMcpSplitScopes(
  candidate: string,
  seen: Set<string>,
  scopes: Scope[]
): void {
  let sep = candidate.indexOf("__");
  while (sep !== -1) {
    if (sep > 0 && sep + 2 < candidate.length) {
      const serverId = candidate.slice(0, sep);
      const tool = candidate.slice(sep + 2);
      const key = `${serverId}\0${tool}`;
      if (!seen.has(key)) {
        seen.add(key);
        scopes.push({
          action: "mcp.tool",
          constraints: { tool: { op: "eq", value: tool } },
          target: { kind: "exact", value: serverId },
        });
      }
    }
    sep = candidate.indexOf("__", sep + 1);
  }
}

function compileHarnessRuleScopes(rule: string): readonly Scope[] {
  const baseScope = compileHarnessRule(rule);
  const trimmed = rule.trim();
  if (trimmed.includes("(") || !trimmed.includes("__")) {
    return [baseScope];
  }
  const scopes: Scope[] = [baseScope];
  const seen = new Set<string>();
  appendMcpSplitScopes(trimmed, seen, scopes);
  if (trimmed.startsWith("mcp__")) {
    appendMcpSplitScopes(trimmed.slice(5), seen, scopes);
  }
  return scopes;
}

interface ProfileKeyOptions {
  readonly agentGeneration?: number;
  readonly agentId: string;
  readonly sessionId: string;
}

const keyPrefixOf = (o: ProfileKeyOptions): string =>
  `harness-profile:${encodeURIComponent(o.sessionId)}:${encodeURIComponent(o.agentId)}:${o.agentGeneration ?? ""}`;

const legacyKeyPrefixOf = (o: ProfileKeyOptions): string =>
  `harness-profile:${o.sessionId}:${o.agentId}:${o.agentGeneration ?? ""}`;

function eqBoundMatches(
  bound: ConstraintBound | undefined,
  expected: string | number
): boolean {
  return bound?.op === "eq" && bound.value === expected;
}

function restrictionBelongsToProfile(
  restriction: Pick<Restriction, "holder">,
  options: ProfileKeyOptions
): boolean {
  const { holder } = restriction;
  if (
    holder?.kind !== "match" ||
    holder.principalKind !== AGENT_SUBJECT_NAMESPACE
  ) {
    return false;
  }
  const attrs = holder.attributes;
  if (
    !(
      eqBoundMatches(attrs?.sessionId, options.sessionId) &&
      eqBoundMatches(attrs?.agentId, options.agentId)
    )
  ) {
    return false;
  }
  return options.agentGeneration === undefined
    ? attrs?.agentGeneration === undefined
    : eqBoundMatches(attrs?.agentGeneration, options.agentGeneration);
}

const harnessProfileDenyPrefix = (options: ProfileKeyOptions): string =>
  `${keyPrefixOf(options)}:deny:`;

export function isOwnedHarnessProfileRestriction(
  restriction: Pick<Restriction, "holder" | "id">,
  options: ProfileKeyOptions
): boolean {
  const encodedPrefix = harnessProfileDenyPrefix(options);
  const legacyPrefix = `${legacyKeyPrefixOf(options)}:deny:`;
  return (
    (restriction.id.startsWith(encodedPrefix) ||
      (legacyPrefix !== encodedPrefix &&
        restriction.id.startsWith(legacyPrefix))) &&
    restrictionBelongsToProfile(restriction, options)
  );
}

function grantBelongsToProfile(
  grant: Pick<Grant, "holder" | "sessionId">,
  options: ProfileKeyOptions
): boolean {
  const expectedVersion =
    options.agentGeneration === undefined
      ? undefined
      : String(options.agentGeneration);
  return (
    grant.sessionId === options.sessionId &&
    grant.holder.kind === "exact" &&
    grant.holder.principal.kind === AGENT_SUBJECT_NAMESPACE &&
    grant.holder.principal.id === options.agentId &&
    grant.holder.principal.version === expectedVersion
  );
}

function isOwnedProfileGrant(
  grant: Pick<Grant, "holder" | "issuanceKey" | "sessionId">,
  options: ProfileKeyOptions
): boolean {
  if (grant.issuanceKey === undefined) {
    return false;
  }
  const encodedPrefix = `${keyPrefixOf(options)}:allow:`;
  const legacyPrefix = `${legacyKeyPrefixOf(options)}:allow:`;
  return (
    (grant.issuanceKey.startsWith(encodedPrefix) ||
      (legacyPrefix !== encodedPrefix &&
        grant.issuanceKey.startsWith(legacyPrefix))) &&
    grantBelongsToProfile(grant, options)
  );
}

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
  const restrictions: AddRestrictionInput[] = profile.disallowedTools.flatMap(
    (rule, index) =>
      compileHarnessRuleScopes(rule).map((scope, scopeIndex) => ({
        holder: restrictionHolder,
        id: restrictionId(
          scopeIndex === 0
            ? `${keyPrefix}:deny:${index}:${rule}`
            : `${keyPrefix}:deny:${index}:${scopeIndex}:${rule}`
        ),
        kind: "deny" as const,
        reason: "Denied by harness profile.",
        scope,
      }))
  );
  const scopedSkillDefaults = defaultSkillToolLists.has(profile.allowedTools);
  const grants: IssueGrantInput[] = profile.allowedTools.flatMap(
    (rule, index) =>
      compileHarnessRuleScopes(rule).map((baseScope, scopeIndex) => ({
        canDelegate: true,
        holder,
        issuanceKey:
          scopeIndex === 0
            ? `${keyPrefix}:allow:${scopedSkillDefaults ? "skill:" : ""}${index}:${rule}`
            : `${keyPrefix}:allow:${scopedSkillDefaults ? "skill:" : ""}${index}:${scopeIndex}:${rule}`,
        issuer: HOST_APPROVER,
        reason: `Allowed by harness profile rule "${rule}".`,
        requestedBy,
        scope:
          scopedSkillDefaults && baseScope.action === "tool.call"
            ? {
                ...baseScope,
                constraints: {
                  ...baseScope.constraints,
                  source: { op: "eq", value: "skill" },
                },
              }
            : baseScope,
        sessionId: options.sessionId,
      }))
  );
  return { grants, restrictions };
}

function pickFreeRestrictionId(
  id: RestrictionId,
  occupiedIds: ReadonlySet<RestrictionId>
): RestrictionId {
  let candidate = id;
  let suffix = 1;
  while (occupiedIds.has(candidate)) {
    candidate = restrictionId(`${id}#${suffix}`);
    suffix += 1;
  }
  return candidate;
}

function indexOwnedDenyRestrictions(
  existing: readonly Restriction[],
  options: ProfileKeyOptions
): Map<string, Restriction[]> {
  const ownedByScope = new Map<string, Restriction[]>();
  for (const r of existing) {
    if (r.kind !== "deny" || !isOwnedHarnessProfileRestriction(r, options)) {
      continue;
    }
    const key = canonicalizeJson(r.scope);
    const list = ownedByScope.get(key);
    if (list === undefined) {
      ownedByScope.set(key, [r]);
    } else {
      list.push(r);
    }
  }
  return ownedByScope;
}

async function reconcileProfileRestrictions(
  authorization: Authorization,
  restrictions: readonly AddRestrictionInput[],
  options: ProfileKeyOptions
): Promise<readonly RestrictionId[]> {
  const existing = await authorization.listRestrictions();
  const occupiedIds = new Set(existing.map((r) => r.id));
  const ownedByScope = indexOwnedDenyRestrictions(existing, options);
  const desired = new Set<RestrictionId>();
  const toInstall: AddRestrictionInput[] = [];
  const restrictionIds: RestrictionId[] = [];
  for (const input of restrictions) {
    const reused = ownedByScope.get(canonicalizeJson(input.scope))?.shift();
    if (reused !== undefined) {
      desired.add(reused.id);
      restrictionIds.push(reused.id);
      continue;
    }
    const resolvedId =
      input.id === undefined
        ? undefined
        : pickFreeRestrictionId(input.id, occupiedIds);
    if (resolvedId !== undefined) {
      occupiedIds.add(resolvedId);
      desired.add(resolvedId);
      restrictionIds.push(resolvedId);
    }
    toInstall.push(
      resolvedId === undefined ? input : { ...input, id: resolvedId }
    );
  }
  for (const input of toInstall) {
    await authorization.restrict(input);
  }
  for (const r of existing) {
    if (isOwnedHarnessProfileRestriction(r, options) && !desired.has(r.id)) {
      await authorization.liftRestriction(r.id);
    }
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
  options: ProfileKeyOptions,
  desiredByScope: ReadonlyMap<string, IssueGrantInput>
): Promise<{
  readonly externallyRevoked: Set<string>;
  readonly kept: Set<string>;
  readonly usedKeys: Set<string>;
}> {
  const usedKeys = new Set<string>();
  const kept = new Set<string>();
  const latestByScope = new Map<string, ScopeGrantStatus>();
  for (const grant of await authorization.listGrants({
    sessionId: options.sessionId,
  })) {
    if (grant.issuanceKey !== undefined) {
      usedKeys.add(grant.issuanceKey);
    }
    if (!isOwnedProfileGrant(grant, options)) {
      continue;
    }
    const key = canonicalizeJson(grant.scope);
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

async function resolveProfileGrantIssuanceKey(
  authorization: Authorization,
  issuanceKey: string | undefined,
  usedKeys: ReadonlySet<string>
): Promise<string | undefined> {
  if (issuanceKey === undefined) {
    return undefined;
  }
  const taken =
    usedKeys.has(issuanceKey) ||
    (await authorization.listGrants({ issuanceKey })).length > 0;
  return taken ? `${issuanceKey}:${crypto.randomUUID()}` : issuanceKey;
}

async function reconcileProfileGrants(
  authorization: Authorization,
  grants: readonly IssueGrantInput[],
  options: ProfileKeyOptions,
  includeGrants: boolean
): Promise<void> {
  const desiredByScope = new Map<string, IssueGrantInput>();
  if (includeGrants) {
    for (const input of grants) {
      const key = canonicalizeJson(input.scope);
      if (!desiredByScope.has(key)) {
        desiredByScope.set(key, input);
      }
    }
  }
  const { externallyRevoked, kept, usedKeys } = await pruneStaleProfileGrants(
    authorization,
    options,
    desiredByScope
  );
  for (const [key, input] of desiredByScope) {
    if (kept.has(key) || externallyRevoked.has(key)) {
      continue;
    }
    const issuanceKey = await resolveProfileGrantIssuanceKey(
      authorization,
      input.issuanceKey,
      usedKeys
    );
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
      options
    );
    await reconcileProfileGrants(
      authorization,
      compiled.grants,
      options,
      options.includeGrants !== false
    );
    return { restrictionIds };
  });
}
