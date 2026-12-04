import {
  type Grant,
  matchesPrincipal,
  type Restriction,
  type RestrictionId,
  type RestrictionKind,
  restrictionId,
} from "@foundry/authorization";
import {
  capabilityIdentity,
  createModuleAccess,
  grantMatches,
  grantToInstallationGrant,
  type Installation,
  type InstallationGrant,
  type InstallationId,
  isGranted,
  MODULE_CAPABILITY_ACTION,
  ModuleAccessError,
  type ModuleAccessRequest,
  type ModuleCommands,
  type ModuleAccess as ModuleGrants,
  type ModuleNetworkAccessRequest,
  type ModuleVersion,
  moduleCapabilityAccessRequest,
  moduleInstallationPrincipal,
  NETWORK_GRANT,
} from "@foundry/modules";
import type { GrantChange, WorksCapability } from "~/main/gateway/provider-kit";
import { WORKS_TASKS } from "~/shared/execution";
import type {
  ModuleAccessRequestView,
  ModuleAccessRestrictionView,
  ModuleAccessView,
  ScopeArea,
} from "~/shared/module-access";
import { OBSERVATION } from "~/shared/observations";
import type { WorksExecution } from "../execution/contract";
import { capabilityProviders } from "./capabilities";
import type { ModuleLibrary } from "./library";
import type { ModuleRuntime } from "./runtime/controller";
import {
  ensureModuleInstallation,
  moduleInstallationId,
} from "./runtime/installation";
import { filesPersistence } from "./runtime/private-files";

export interface ModuleAccessOptions {
  readonly capabilities: readonly WorksCapability[];
  readonly execution: Pick<WorksExecution, "dispatch">;
  readonly library: Pick<ModuleLibrary, "details" | "release">;
  readonly now?: () => Date;
  readonly runtime: Pick<ModuleRuntime, "revoked">;
  readonly store: ModuleCommands;
}

export interface ModuleRestrictionInput {
  readonly capability: string;
  readonly kind: RestrictionKind;
  readonly reason: string;
  readonly version?: number;
}

export function networkAccess(
  restart: (moduleId: string) => Promise<number>
): WorksCapability {
  const restarting =
    (change: "approved" | "revoked") =>
    async ({ moduleId }: GrantChange) => {
      try {
        return { restarted: await restart(moduleId) };
      } catch (error) {
        throw new ModuleAccessError(
          `Network access was ${change}, but the running app did not stop. Turn the Module off to stop it.`,
          { cause: error }
        );
      }
    };
  return {
    approved: restarting("approved"),
    capability: NETWORK_GRANT.capability,
    revoked: restarting("revoked"),
  };
}

export class ModuleAccess {
  readonly #capabilities: readonly WorksCapability[];
  readonly #execution: ModuleAccessOptions["execution"];
  readonly #grants: ModuleGrants;
  readonly #library: ModuleAccessOptions["library"];
  readonly #now: () => Date;
  readonly #runtime: ModuleAccessOptions["runtime"];
  readonly #store: ModuleCommands;

  constructor(options: ModuleAccessOptions) {
    this.#capabilities = options.capabilities;
    this.#execution = options.execution;
    this.#library = options.library;
    this.#now = options.now ?? (() => new Date());
    this.#runtime = options.runtime;
    this.#store = options.store;
    this.#grants = createModuleAccess({
      invocations: {
        revoke: ({ capability, installationId }) =>
          options.runtime.revoked({ capability, installationId }),
      },
      providers: capabilityProviders(options.capabilities),
      store: options.store,
    });
  }

  async get(moduleId: string): Promise<ModuleAccessView> {
    const { activeGrants, grants, installation, restrictions, version } =
      await this.#target(moduleId);
    const requests = version
      ? await this.#requests(moduleId, installation, version)
      : [];
    const blocked = await this.#blockedRequests(
      moduleId,
      requests,
      restrictions
    );
    return view(this.#capabilities, {
      activeGrants,
      blocked,
      grants,
      installation,
      moduleId,
      requests,
      restrictions,
      version,
    });
  }

  approve(moduleId: string, capability: string): Promise<ModuleAccessView> {
    return this.#execution.dispatch(
      WORKS_TASKS.access,
      { correlation: { moduleId } },
      async (context) => {
        const target = await this.#target(moduleId);
        const { version } = target;
        if (!version) {
          throw new ModuleAccessError(
            "Build a release before approving access"
          );
        }
        const installation =
          target.installation ??
          (await ensureModuleInstallation(this.#store, version, this.#now()));
        await this.#grants.approve({ capability, installation, version });
        let restarted: { readonly restarted?: number } | undefined;
        try {
          const result = await this.#capability(capability)?.approved?.({
            installationId: installation.id,
            moduleId,
          });
          restarted = result ?? undefined;
        } finally {
          await context.observe({
            data: {
              action: "approve",
              capability,
              moduleId,
              tag: version.tag,
              ...restarted,
            },
            kind: "result",
            type: OBSERVATION.access,
          });
        }
        return this.get(moduleId);
      }
    );
  }

  revoke(moduleId: string, capability: string): Promise<ModuleAccessView> {
    return this.#execution.dispatch(
      WORKS_TASKS.access,
      { correlation: { moduleId } },
      async (context) => {
        const installationId = moduleInstallationId(moduleId);
        await this.#grants.revoke({ capability, installationId });
        let restarted: { readonly restarted?: number } | undefined;
        try {
          const result = await this.#capability(capability)?.revoked?.({
            installationId,
            moduleId,
          });
          restarted = result ?? undefined;
        } finally {
          await context.observe({
            data: {
              action: "revoke",
              capability,
              moduleId,
              ...restarted,
            },
            kind: "result",
            type: OBSERVATION.access,
          });
        }
        return this.get(moduleId);
      }
    );
  }

  restrict(
    moduleId: string,
    input: ModuleRestrictionInput
  ): Promise<ModuleAccessView> {
    return this.#execution.dispatch(
      WORKS_TASKS.access,
      { correlation: { moduleId } },
      async (context) => {
        const installationId = moduleInstallationId(moduleId);
        const version = input.version ?? 1;
        const targetValue = capabilityIdentity(input.capability, version);
        const restriction = await this.#store.authorization.restrict({
          holder: {
            kind: "exact",
            principal: moduleInstallationPrincipal(installationId),
          },
          kind: input.kind,
          reason: input.reason,
          scope: {
            action: MODULE_CAPABILITY_ACTION,
            target: { kind: "exact", value: targetValue },
          },
        });
        let restarted: { readonly restarted?: number } | undefined;
        try {
          if (input.kind === "deny") {
            this.#runtime.revoked({
              capability: input.capability,
              installationId,
            });
            const result = await this.#capability(input.capability)?.revoked?.({
              installationId,
              moduleId,
            });
            restarted = result ?? undefined;
          }
        } finally {
          await context.observe({
            data: {
              action: "restrict",
              capability: input.capability,
              kind: input.kind,
              moduleId,
              restrictionId: restriction.id,
              ...restarted,
            },
            kind: "result",
            type: OBSERVATION.access,
          });
        }
        return this.get(moduleId);
      }
    );
  }

  liftRestriction(moduleId: string, id: string): Promise<ModuleAccessView> {
    return this.#execution.dispatch(
      WORKS_TASKS.access,
      { correlation: { moduleId } },
      async (context) => {
        const installationId = moduleInstallationId(moduleId);
        const parsedId = restrictionId(id);
        const existing =
          await this.#store.authorization.getRestriction(parsedId);
        if (existing === null) {
          throw new ModuleAccessError("Restriction not found");
        }
        if (!isModuleRestriction(existing, installationId)) {
          throw new ModuleAccessError(
            "This restriction does not belong to this module and cannot be lifted here"
          );
        }
        await this.#store.authorization.liftRestriction(parsedId);
        const capability = capabilityOfRestriction(existing);
        let restarted: { readonly restarted?: number } | undefined;
        try {
          if (capability === NETWORK_GRANT.capability) {
            const result = await this.#capability(capability)?.approved?.({
              installationId,
              moduleId,
            });
            restarted = result ?? undefined;
          }
        } finally {
          await context.observe({
            data: {
              action: "lift-restriction",
              ...(capability === null ? {} : { capability }),
              moduleId,
              restrictionId: parsedId,
              ...restarted,
            },
            kind: "result",
            type: OBSERVATION.access,
          });
        }
        return this.get(moduleId);
      }
    );
  }

  #capability(capability: string): WorksCapability | undefined {
    return this.#capabilities.find(
      (candidate) => candidate.capability === capability
    );
  }

  async #target(moduleId: string): Promise<{
    readonly activeGrants: readonly Grant[];
    readonly grants: readonly InstallationGrant[];
    readonly installation: Installation | null;
    readonly restrictions: readonly Restriction[];
    readonly version: ModuleVersion | null;
  }> {
    const details = await this.#library.details(moduleId);
    const installationId = moduleInstallationId(moduleId);
    const principal = moduleInstallationPrincipal(installationId);
    const [gateway, activeGrants, allRestrictions] = await Promise.all([
      this.#store.getGatewayContext(installationId),
      this.#store.authorization.listGrants({
        action: MODULE_CAPABILITY_ACTION,
        principal,
        state: "active",
      }),
      this.#store.authorization.listRestrictions({
        action: MODULE_CAPABILITY_ACTION,
      }),
    ]);
    const restrictions = allRestrictions.filter(
      (restriction) =>
        restriction.holder === undefined ||
        matchesPrincipal(restriction.holder, principal)
    );
    const installation = gateway?.installation ?? null;
    const contentId =
      details?.releases[0]?.contentId ?? installation?.contentId;
    const version = contentId
      ? await this.#library.release(moduleId, contentId)
      : null;
    return {
      activeGrants,
      grants: gateway?.grants ?? [],
      installation,
      restrictions,
      version,
    };
  }

  async #blockedRequests(
    moduleId: string,
    requests: readonly ModuleAccessRequest[],
    restrictions: readonly Restriction[]
  ): Promise<ReadonlyMap<string, ModuleAccessRequestView["blockedBy"]>> {
    const blocked = new Map<string, ModuleAccessRequestView["blockedBy"]>();
    if (restrictions.length === 0) {
      return blocked;
    }
    const installationId = moduleInstallationId(moduleId);
    const byId = new Map<RestrictionId, Restriction>(
      restrictions.map((restriction) => [restriction.id, restriction])
    );
    for (const request of requests) {
      if (request.constraintsDigest === null) {
        continue;
      }
      const decision = await this.#store.authorization.check(
        moduleCapabilityAccessRequest({
          capability: request.capability,
          constraintsDigest: request.constraintsDigest,
          installationId,
          version: request.version,
        })
      );
      if (decision.kind !== "allow" && decision.restrictionId !== undefined) {
        const restriction = byId.get(decision.restrictionId);
        if (restriction !== undefined) {
          blocked.set(request.capability, {
            kind: restriction.kind,
            reason: restriction.reason,
            restrictionId: restriction.id,
          });
        }
      }
    }
    return blocked;
  }

  #requests(
    moduleId: string,
    installation: Installation | null,
    version: ModuleVersion
  ): Promise<readonly ModuleAccessRequest[]> {
    return this.#grants.requests({
      installation: installation ?? {
        generation: 0,
        id: moduleInstallationId(moduleId),
        moduleId: version.moduleId,
      },
      version,
    });
  }
}

function isModuleRestriction(
  restriction: Restriction,
  installationId: InstallationId
): boolean {
  const principal = moduleInstallationPrincipal(installationId);
  return (
    restriction.scope.action === MODULE_CAPABILITY_ACTION &&
    restriction.holder?.kind === "exact" &&
    restriction.holder.principal.kind === principal.kind &&
    restriction.holder.principal.id === principal.id
  );
}

function capabilityOfRestriction(restriction: Restriction): string | null {
  if (restriction.scope.target.kind !== "exact") {
    return null;
  }
  const separator = restriction.scope.target.value.lastIndexOf("@");
  return separator <= 0
    ? restriction.scope.target.value
    : restriction.scope.target.value.slice(0, separator);
}

function restrictionTargetLabel(restriction: Restriction): string {
  const { target } = restriction.scope;
  switch (target.kind) {
    case "any":
      return "*";
    case "exact":
      return target.value;
    case "prefix":
      return `${target.value}*`;
    case "in":
      return target.values.join(", ");
    default:
      return "*";
  }
}

function view(
  capabilities: readonly WorksCapability[],
  target: {
    readonly activeGrants: readonly Grant[];
    readonly blocked: ReadonlyMap<string, ModuleAccessRequestView["blockedBy"]>;
    readonly grants: readonly InstallationGrant[];
    readonly installation: Installation | null;
    readonly moduleId: string;
    readonly requests: readonly ModuleAccessRequest[];
    readonly restrictions: readonly Restriction[];
    readonly version: ModuleVersion | null;
  }
): ModuleAccessView {
  const {
    activeGrants,
    blocked,
    grants,
    installation,
    moduleId,
    requests,
    restrictions,
    version,
  } = target;
  const grantIdByCapability = new Map<string, string>();
  for (const grant of activeGrants) {
    const projected = grantToInstallationGrant(grant);
    if (projected !== null) {
      grantIdByCapability.set(projected.capability, grant.id);
    }
  }
  const approved = (request: ModuleAccessRequest) =>
    isGranted(grants, request) && blocked.get(request.capability) === undefined;
  const network = requests.find(
    (request): request is ModuleNetworkAccessRequest =>
      request.kind === "network" && approved(request)
  );
  const scopeOf = (request: ModuleAccessRequest) => {
    if (request.kind !== "capability") {
      return;
    }
    const scope = capabilities.find(
      (candidate) => candidate.capability === request.capability
    )?.scope;
    const reaches = scope?.of(request.request.constraints ?? null);
    return scope && reaches ? { area: scope.area, reaches } : undefined;
  };
  const scope: Record<ScopeArea, readonly string[]> = {
    artifacts: [],
    workflows: [],
  };
  for (const request of requests) {
    const reach = scopeOf(request);
    if (reach && approved(request)) {
      scope[reach.area] = reach.reaches;
    }
  }
  return {
    grants: grants.map((grant) => {
      const grantId = grantIdByCapability.get(grant.capability);
      return {
        capability: grant.capability,
        current: requests.some((request) => grantMatches(grant, request)),
        ...(grantId === undefined ? {} : { grantId }),
        kind:
          grant.capability === NETWORK_GRANT.capability
            ? "network"
            : "capability",
        version: grant.version,
      };
    }),
    installation: installation
      ? { enabled: installation.enabled, status: installation.status }
      : null,
    moduleId,
    privateFiles: version ? filesPersistence(version.manifest) : null,
    requests: requests.map((request) => {
      const blockedBy = blocked.get(request.capability);
      return {
        ...(request.kind === "capability"
          ? { alias: request.request.alias }
          : { destinations: request.destinations.map(destinationLabel) }),
        approved: isGranted(grants, request),
        availability: request.availability,
        ...(blockedBy === undefined ? {} : { blockedBy }),
        capability: request.capability,
        kind: request.kind,
        reason: request.reason,
        required: request.required,
        ...withScope(scopeOf(request)),
        version: request.version,
      };
    }),
    restrictions: restrictions.map(
      (restriction): ModuleAccessRestrictionView => ({
        capability: capabilityOfRestriction(restriction),
        id: restriction.id,
        kind: restriction.kind,
        liftable: isModuleRestriction(
          restriction,
          moduleInstallationId(moduleId)
        ),
        reason: restriction.reason,
        target: restrictionTargetLabel(restriction),
      })
    ),
    scope: {
      ...scope,
      network: network?.destinations.map(destinationLabel) ?? [],
    },
    version: version
      ? { contentId: version.contentId, tag: version.tag }
      : null,
  };
}

function withScope(scope: ModuleAccessRequestView["scope"]) {
  return scope === undefined ? {} : { scope };
}

function destinationLabel(destination: {
  readonly host: string;
  readonly ports?: readonly number[];
}): string {
  return destination.ports === undefined
    ? destination.host
    : `${destination.host}:${destination.ports.join(",")}`;
}
