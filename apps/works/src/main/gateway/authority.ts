import type { Permit } from "@foundry/authorization";
import {
  type ModuleCommands,
  type ModuleGatewayContext,
  moduleCapabilityAccessRequest,
} from "@foundry/modules";
import type { ModulePrincipal } from "@foundry/modules/gateway";
import { denied } from "./provider-kit";

export interface RequiredGrant {
  readonly capability: string;
  readonly digest: string;
  readonly version?: number;
}

export async function authorizeRuntimePermit(
  store: Pick<ModuleCommands, "authorization" | "getGatewayContext">,
  principal: ModulePrincipal,
  grant: RequiredGrant,
  invocationId: string,
  signal?: AbortSignal
): Promise<{
  readonly context: ModuleGatewayContext;
  readonly permit: Permit;
}> {
  const context = await admitLiveRuntime(store, principal);
  const outcome = await store.authorization.authorize(
    moduleCapabilityAccessRequest({
      capability: grant.capability,
      constraintsDigest: grant.digest,
      installationId: principal.installationId,
      sessionId: principal.runtimeInstanceId,
      version: grant.version ?? 1,
    }),
    invocationId,
    {
      idempotent: true,
      openPending: false,
      ...(signal === undefined ? {} : { signal }),
    }
  );
  if (outcome.kind !== "permitted") {
    throw denied(
      outcome.kind === "denied"
        ? `${grant.capability} is denied: ${outcome.reason}`
        : `${grant.capability} is not approved`
    );
  }
  return { context, permit: outcome.permit };
}

async function admitLiveRuntime(
  store: Pick<ModuleCommands, "getGatewayContext">,
  principal: ModulePrincipal
): Promise<ModuleGatewayContext> {
  const context = await store.getGatewayContext(principal.installationId);
  if (context === null) {
    throw denied("This app is no longer running");
  }
  const { installation } = context;
  if (
    installation.generation !== principal.generation ||
    installation.contentId !== principal.contentId ||
    (installation.status !== "starting" && installation.status !== "active")
  ) {
    throw denied("This app is no longer running");
  }
  return context;
}
