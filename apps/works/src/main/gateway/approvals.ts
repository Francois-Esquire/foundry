import {
  AuthorizationStateError,
  type Grant,
  grantId as parseGrantId,
} from "@foundry/authorization";
import {
  grantToInstallationGrant,
  type InstallationId,
  MODULE_CAPABILITY_ACTION,
  MODULE_HOST_PRINCIPAL,
  MODULE_INSTALLATION_PRINCIPAL_KIND,
  ModuleAccessError,
  type ModuleCommands,
  moduleInstallationPrincipal,
} from "@foundry/modules";
import type { WorksExecution } from "~/main/execution/contract";
import type { ModuleLibrary } from "~/main/modules/library";
import { latest } from "~/main/platform/latest";
import type {
  ApprovalDecision,
  ApprovalSnapshot,
  PendingApprovalView,
} from "~/shared/approvals";
import { WORKS_TASKS } from "~/shared/execution";
import { OBSERVATION } from "~/shared/observations";

export interface ModuleApprovalsOptions {
  readonly execution: Pick<WorksExecution, "dispatch">;
  readonly library: Pick<ModuleLibrary, "list">;
  readonly store: Pick<ModuleCommands, "authorization" | "getGatewayContext">;
}

export interface ResolveApprovalInput {
  readonly decision: ApprovalDecision;
  readonly grantId: string;
  readonly reason?: string;
}

export class ModuleApprovals {
  readonly #execution: ModuleApprovalsOptions["execution"];
  readonly #library: ModuleApprovalsOptions["library"];
  readonly #store: ModuleApprovalsOptions["store"];
  #revision = 0;

  constructor(options: ModuleApprovalsOptions) {
    this.#execution = options.execution;
    this.#library = options.library;
    this.#store = options.store;
  }

  async list(): Promise<readonly PendingApprovalView[]> {
    const pendingGrants = await this.#store.authorization.listGrants({
      action: MODULE_CAPABILITY_ACTION,
      state: "pending",
    });
    if (pendingGrants.length === 0) {
      return [];
    }
    const modules = await this.#library.list();
    const namesById = new Map(modules.map((entry) => [entry.id, entry.name]));
    const views: PendingApprovalView[] = [];
    for (const grant of pendingGrants) {
      const view = await this.#project(grant, namesById);
      if (view !== null) {
        views.push(view);
      }
    }
    views.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    return views;
  }

  watch(signal?: AbortSignal): AsyncGenerator<ApprovalSnapshot, void> {
    return latest({
      read: async (): Promise<ApprovalSnapshot> => {
        const pending = await this.list();
        this.#revision += 1;
        return { pending, revision: this.#revision };
      },
      same: (previous, next) =>
        previous.pending.length === next.pending.length &&
        previous.pending.every(
          (entry, index) => entry.grantId === next.pending[index]?.grantId
        ),
      signal,
      subscribe: (changed) =>
        this.#store.authorization.watch((event) => {
          if (
            event.type === "grant.requested" ||
            event.type === "grant.approved" ||
            event.type === "grant.denied" ||
            event.type === "grant.revoked"
          ) {
            changed();
          }
        }),
    });
  }

  resolve(input: ResolveApprovalInput): Promise<void> {
    const parsedId = parseGrantId(input.grantId);
    return this.#execution.dispatch(
      WORKS_TASKS.access,
      { correlation: { grantId: parsedId } },
      async (context) => {
        const existing = await this.#store.authorization.getGrant(parsedId);
        if (existing === null) {
          throw new ModuleAccessError("Approval request was not found");
        }
        if (existing.state !== "pending") {
          throw new AuthorizationStateError(
            `Approval request ${parsedId} is already ${existing.state}`
          );
        }
        const projected = grantToInstallationGrant(existing);
        const installationId = installationIdOf(existing);
        if (projected === null || installationId === null) {
          throw new ModuleAccessError(
            "This approval request does not belong to a Module capability"
          );
        }
        const gatewayContext =
          await this.#store.getGatewayContext(installationId);
        const moduleId =
          gatewayContext?.installation.moduleId ?? installationId;

        if (input.decision === "deny") {
          await this.#store.authorization.deny(parsedId, {
            approver: MODULE_HOST_PRINCIPAL,
            reason: input.reason?.trim() || "Denied by user",
          });
        } else if (input.decision === "once") {
          await this.#store.authorization.approve(parsedId, {
            approver: MODULE_HOST_PRINCIPAL,
            rootAuthority: true,
            usesRemaining: 1,
          });
        } else if (input.decision === "session") {
          const runtimeInstanceId =
            gatewayContext?.installation.runtimeInstanceId;
          if (!runtimeInstanceId) {
            throw new ModuleAccessError(
              "The Module is no longer running, so session approval is unavailable"
            );
          }
          await this.#store.authorization.approve(parsedId, {
            approver: MODULE_HOST_PRINCIPAL,
            rootAuthority: true,
            sessionId: runtimeInstanceId,
          });
        } else {
          await this.#store.authorization.approve(parsedId, {
            approver: MODULE_HOST_PRINCIPAL,
            rootAuthority: true,
          });
        }

        await context.observe({
          data: {
            action: "resolve-approval",
            capability: projected.capability,
            decision: input.decision,
            grantId: parsedId,
            moduleId,
          },
          kind: "result",
          type: OBSERVATION.access,
        });
      }
    );
  }

  async stoppedInstallation(installationId: InstallationId): Promise<void> {
    const principal = moduleInstallationPrincipal(installationId);
    const grants = await this.#store.authorization.listGrants({
      action: MODULE_CAPABILITY_ACTION,
      principal,
      state: ["pending", "active"],
    });
    for (const grant of grants) {
      if (grant.state === "pending" || grant.sessionId !== undefined) {
        await this.#store.authorization
          .revoke({ grantId: grant.id, kind: "grant" }, "Module stopped")
          .catch(() => undefined);
      }
    }
  }

  async #project(
    grant: Grant,
    namesById: ReadonlyMap<string, string>
  ): Promise<PendingApprovalView | null> {
    const projected = grantToInstallationGrant(grant);
    const installationId = installationIdOf(grant);
    if (projected === null || installationId === null) {
      return null;
    }
    const context = await this.#store.getGatewayContext(installationId);
    const moduleId = context?.installation.moduleId ?? installationId;
    return {
      capability: projected.capability,
      constraintsDigest: projected.constraintsDigest,
      createdAt: new Date(grant.createdAt).toISOString(),
      grantId: grant.id,
      installationId,
      invocationId: grant.invocationId ?? null,
      moduleId,
      moduleName: namesById.get(moduleId) ?? moduleId,
      reason: grant.reason ?? null,
      version: projected.version,
    };
  }
}

function installationIdOf(grant: Grant): InstallationId | null {
  if (
    grant.holder.kind !== "exact" ||
    grant.holder.principal.kind !== MODULE_INSTALLATION_PRINCIPAL_KIND
  ) {
    return null;
  }
  return grant.holder.principal.id as InstallationId;
}
