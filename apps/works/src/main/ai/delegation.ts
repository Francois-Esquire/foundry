import type {
  Authorization,
  Grant,
  GrantId,
  Permit,
  Principal,
} from "@foundry/authorization";
import {
  capabilityIdentity,
  MODULE_CAPABILITY_ACTION,
  moduleInstallationPrincipal,
} from "@foundry/modules";
import type { ModulePrincipal } from "@foundry/modules/gateway";
import { denied } from "~/main/gateway/provider-kit";

const MODULE_DELEGATE_PRINCIPAL_KIND = "module.delegate";

export interface DelegationRegistrar {
  onGrant(grantId: GrantId): void;
  onPermit(permit: Permit): void;
}

export type AgentDelegationAuthorization = Pick<
  Authorization,
  "authorize" | "grant" | "listGrants" | "revoke"
>;

function normalizeCapabilityTarget(capability: string): string {
  return capability.includes("@")
    ? capability
    : capabilityIdentity(capability, 1);
}

function targetCoveredByGrant(grant: Grant, targetValue: string): boolean {
  const { target } = grant.scope;
  if (target.kind === "any") {
    return true;
  }
  if (target.kind === "exact") {
    return target.value === targetValue;
  }
  if (target.kind === "prefix") {
    return targetValue.startsWith(target.value);
  }
  if (target.kind === "in") {
    return target.values.includes(targetValue);
  }
  return false;
}

export async function delegateAgentCapabilities(input: {
  readonly authorization: AgentDelegationAuthorization | undefined;
  readonly capabilities: readonly string[];
  readonly delegationId: string;
  readonly principal: ModulePrincipal;
  readonly register: DelegationRegistrar;
}): Promise<void> {
  const { authorization, capabilities, delegationId, principal, register } =
    input;
  if (authorization === undefined) {
    throw denied(
      "Delegated capabilities require the Works authorization control plane"
    );
  }
  const parentPrincipal = moduleInstallationPrincipal(principal.installationId);
  const activeGrants = await authorization.listGrants({
    action: MODULE_CAPABILITY_ACTION,
    principal: parentPrincipal,
    state: "active",
  });
  const delegatePrincipal: Principal = {
    id: `${principal.moduleId}:agent:${delegationId}`,
    kind: MODULE_DELEGATE_PRINCIPAL_KIND,
  };

  for (const capability of capabilities) {
    const targetValue = normalizeCapabilityTarget(capability);
    const parentGrant = activeGrants.find(
      (grant) =>
        grant.canDelegate &&
        (grant.sessionId === undefined ||
          grant.sessionId === principal.runtimeInstanceId) &&
        targetCoveredByGrant(grant, targetValue)
    );
    if (parentGrant === undefined) {
      throw denied(
        `Capability "${capability}" cannot be delegated to this agent run (no active delegable grant)`
      );
    }
    const childGrant = await authorization.grant({
      canDelegate: false,
      holder: { kind: "exact", principal: delegatePrincipal },
      issuer: parentPrincipal,
      parentIds: [parentGrant.id],
      reason: `Attenuated capability for agent run ${delegationId}`,
      requestedBy: parentPrincipal,
      scope: {
        action: MODULE_CAPABILITY_ACTION,
        ...(parentGrant.scope.constraintsDigest === undefined
          ? {}
          : { constraintsDigest: parentGrant.scope.constraintsDigest }),
        target: { kind: "exact", value: targetValue },
      },
      sessionId: principal.runtimeInstanceId,
    });
    register.onGrant(childGrant.id);

    const outcome = await authorization.authorize(
      {
        action: MODULE_CAPABILITY_ACTION,
        ...(parentGrant.scope.constraintsDigest === undefined
          ? {}
          : { constraintsDigest: parentGrant.scope.constraintsDigest }),
        principal: delegatePrincipal,
        sessionId: principal.runtimeInstanceId,
        target: targetValue,
      },
      `agent:${delegationId}:cap:${targetValue}`,
      { openPending: false }
    );
    if (outcome.kind !== "permitted") {
      throw denied(
        outcome.kind === "denied"
          ? `Delegated capability "${capability}" is denied: ${outcome.reason}`
          : `Delegated capability "${capability}" is not approved`
      );
    }
    register.onPermit(outcome.permit);
  }
}
