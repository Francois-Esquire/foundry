import type {
  AccessRequest,
  Authorization,
  Grant,
  GrantId,
  Permit,
  Principal,
  Scope,
} from "@foundry/authorization";
import { denied } from "./provider-kit";

const MODULE_DELEGATE_PRINCIPAL_KIND = "module.delegate";

function moduleDelegatePrincipal(
  moduleId: string,
  delegationId: string
): Principal {
  return {
    id: JSON.stringify([moduleId, delegationId]),
    kind: MODULE_DELEGATE_PRINCIPAL_KIND,
  };
}

interface DelegateModuleGrantInput {
  readonly canDelegate?: boolean;
  readonly delegate: Principal;
  readonly expiresAt?: number;
  readonly parentGrantId: GrantId;
  readonly parentPrincipal: Principal;
  readonly reason?: string;
  readonly scope: Scope;
  readonly sessionId?: string;
  readonly usesRemaining?: number;
}

interface AuthorizeDelegatedPermitInput {
  readonly invocationId: string;
  readonly request: AccessRequest;
  readonly signal?: AbortSignal;
}

export interface ModuleDelegation {
  authorize(input: AuthorizeDelegatedPermitInput): Promise<Permit>;
  delegate(input: DelegateModuleGrantInput): Promise<Grant>;
  principal(moduleId: string, delegationId: string): Principal;
}

function delegateModuleGrant(
  authorization: Pick<Authorization, "grant">,
  input: DelegateModuleGrantInput
): Promise<Grant> {
  return authorization.grant({
    canDelegate: input.canDelegate ?? false,
    ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
    holder: { kind: "exact", principal: input.delegate },
    issuer: input.parentPrincipal,
    parentIds: [input.parentGrantId],
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    requestedBy: input.parentPrincipal,
    scope: input.scope,
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    ...(input.usesRemaining === undefined
      ? {}
      : { usesRemaining: input.usesRemaining }),
  });
}

async function authorizeDelegatedPermit(
  authorization: Pick<Authorization, "authorize">,
  input: AuthorizeDelegatedPermitInput
): Promise<Permit> {
  const outcome = await authorization.authorize(
    input.request,
    input.invocationId,
    {
      openPending: false,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }
  );
  if (outcome.kind !== "permitted") {
    throw denied(
      outcome.kind === "denied"
        ? `Delegated action is denied: ${outcome.reason}`
        : "Delegated action is not approved"
    );
  }
  return outcome.permit;
}

export function createModuleDelegation(
  authorization: Pick<Authorization, "authorize" | "grant">
): ModuleDelegation {
  const delegation: ModuleDelegation = {
    authorize: (input) => authorizeDelegatedPermit(authorization, input),
    delegate: (input) => delegateModuleGrant(authorization, input),
    principal: moduleDelegatePrincipal,
  };
  return Object.freeze(delegation);
}
