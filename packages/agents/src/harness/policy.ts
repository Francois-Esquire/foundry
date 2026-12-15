import {
  type Authorization,
  matchesPrincipal,
  type Scope,
  scopesOverlap,
} from "@foundry/authorization";
import type {
  HarnessPermissionProfile,
  HarnessPolicyRestriction,
  HarnessPolicyScope,
  HarnessTurnDriver,
} from "@foundry/core/agents";
import { capabilityToAccessRequest } from "../authorization/authorization";
import type { HarnessAuthoritySettings } from "./harness-session";
import {
  compileHarnessProfile,
  isOwnedHarnessProfileRestriction,
} from "./permission-profile";

export interface DriverPolicyCheckOptions {
  readonly agentGeneration?: number;
  readonly agentId: string;
  readonly attachedHostTools?: readonly string[];
  readonly authoritySessionId?: string;
  readonly authorization: Authorization;
  readonly hasCallerApprovalHook: boolean;
  readonly principalAttributes?: HarnessAuthoritySettings["principalAttributes"];
  readonly profile: HarnessPermissionProfile;
  readonly sessionId: string;
}

const NATIVE_CAPABILITY_ACTIONS = [
  "*",
  "fs.read",
  "web.fetch",
  "mcp.tool",
] as const;

export async function assertDriverEnforceable(
  driver: HarnessTurnDriver,
  options: DriverPolicyCheckOptions
): Promise<void> {
  const capabilities = driver.capabilities as
    | HarnessTurnDriver["capabilities"]
    | undefined;
  const generic =
    driver.assertPolicyEnforceable === undefined &&
    capabilities?.enforcesApprovalHook !== true &&
    capabilities?.nativeCodingTools !== false;
  if (driver.assertPolicyEnforceable === undefined && !generic) {
    return;
  }

  const authoritySessionId = options.authoritySessionId ?? options.sessionId;
  const profileContext = {
    ...(options.agentGeneration === undefined
      ? {}
      : { agentGeneration: options.agentGeneration }),
    agentId: options.agentId,
    sessionId: authoritySessionId,
  };
  const { principal } = capabilityToAccessRequest({
    ...profileContext,
    capability: { kind: "tool.call", source: "harness", tool: "" },
    ...(options.principalAttributes === undefined
      ? {}
      : { principalAttributes: options.principalAttributes }),
  });
  const compiledRestrictions = compileHarnessProfile(
    options.profile,
    profileContext
  ).restrictions;

  const restrictionsAffecting = async (
    scopes: readonly HarnessPolicyScope[]
  ): Promise<readonly HarnessPolicyRestriction[]> => {
    if (scopes.length === 0) {
      return [];
    }
    const authScopes: Scope[] = scopes.map((scope) => ({
      action: scope.action,
      ...(scope.source === undefined
        ? {}
        : { constraints: { source: { op: "eq", value: scope.source } } }),
      target: scope.target,
    }));
    const persisted = (
      await options.authorization.restrictionsAffecting(principal, authScopes, {
        sessionId: authoritySessionId,
      })
    ).filter((r) => !isOwnedHarnessProfileRestriction(r, profileContext));
    const compiled = compiledRestrictions.filter(
      (r) =>
        (r.holder === undefined ||
          matchesPrincipal(r.holder, principal, "restrictive")) &&
        authScopes.some((s) => scopesOverlap(r.scope, s))
    );
    return [...persisted, ...compiled].map(({ id, kind, reason, scope }) => {
      const toolBound = scope.constraints?.tool;
      const tool =
        toolBound?.op === "eq" && typeof toolBound.value === "string"
          ? toolBound.value
          : undefined;
      return {
        ...(id === undefined ? {} : { id }),
        kind,
        reason,
        scope: {
          action: scope.action,
          target: scope.target,
          ...(tool === undefined ? {} : { tool }),
        },
      };
    });
  };

  if (driver.assertPolicyEnforceable !== undefined) {
    await driver.assertPolicyEnforceable({
      ...(options.attachedHostTools === undefined
        ? {}
        : { attachedHostTools: options.attachedHostTools }),
      hasCallerApprovalHook: options.hasCallerApprovalHook,
      profile: options.profile,
      restrictionsAffecting,
    });
    return;
  }

  if (options.hasCallerApprovalHook) {
    throw new Error(
      `${driver.id} cannot enforce a caller approvalHook on built-in coding tools. Omit approvalHook or use Claude Code.`
    );
  }
  const nativeTools = capabilities?.nativeTools;
  const nativeToolSet =
    nativeTools === undefined
      ? undefined
      : new Set(nativeTools.map((tool) => tool.toLowerCase()));
  const attachedHostToolSet = new Set(
    (options.attachedHostTools ?? []).map((tool) => tool.toLowerCase())
  );
  const toolScopes: HarnessPolicyScope[] =
    nativeTools !== undefined && nativeTools.length > 0
      ? nativeTools.map((tool) => ({
          action: "tool.call",
          source: "harness",
          target: { kind: "exact", value: tool.toLowerCase() },
        }))
      : [{ action: "tool.call", source: "harness", target: { kind: "any" } }];
  const matching = await restrictionsAffecting([
    ...toolScopes,
    ...NATIVE_CAPABILITY_ACTIONS.map((action) => ({
      action,
      target: { kind: "any" as const },
    })),
  ]);
  const blocked = matching.find((restriction) => {
    if (
      restriction.scope.action === "tool.call" &&
      restriction.scope.target.kind === "exact"
    ) {
      const target = restriction.scope.target.value.toLowerCase();
      if (attachedHostToolSet.has(target) && !nativeToolSet?.has(target)) {
        return false;
      }
    }
    return true;
  });
  if (blocked !== undefined) {
    throw new Error(
      `${driver.id} cannot enforce Authorization ${blocked.kind} restriction (${blocked.reason}) on built-in coding tools. Remove this restriction or use Claude Code.`
    );
  }
}
