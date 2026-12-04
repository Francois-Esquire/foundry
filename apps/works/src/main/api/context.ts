import {
  ArtifactExistsError,
  ArtifactInUseError,
  ArtifactNotFoundError,
  FileTooLargeError,
  InvalidArtifactInputError,
  StaleContentError,
} from "@foundry/artifacts";
import {
  AuthorizationDeniedError,
  AuthorizationNotFoundError,
  AuthorizationStateError,
  AuthorizationValidationError,
} from "@foundry/authorization";
import {
  ModuleAccessError,
  ModuleSettingsError,
  ModuleStoreConflictError,
} from "@foundry/modules";
import { ORPCError, os } from "@orpc/server";
import type { EditorResolver } from "~/main/artifacts/resolver";
import type { WorksArtifacts } from "~/main/artifacts/service";
import type { ExecutionAudit } from "~/main/execution/audit";
import type { ModuleApprovals } from "~/main/gateway/approvals";
import type { ModuleAccess } from "~/main/modules/access";
import type { ModuleAuthoring } from "~/main/modules/authoring/service";
import type { ModuleBuilds } from "~/main/modules/builds/controller";
import type { ModuleLibrary } from "~/main/modules/library";
import type { ModulePower } from "~/main/modules/power";
import type { ModuleSessions } from "~/main/modules/runtime/controller";
import type { ModuleSettings } from "~/main/modules/settings";
import type { SystemTheme } from "~/main/system/theme";
import type { Vault } from "~/main/vault/vault";

export interface RouterContext {
  access?: Pick<
    ModuleAccess,
    "approve" | "get" | "liftRestriction" | "restrict" | "revoke"
  >;
  approvals?: Pick<ModuleApprovals, "list" | "resolve" | "watch">;
  artifacts?: WorksArtifacts;
  audit?: Pick<ExecutionAudit, "watch">;
  authoring?: ModuleAuthoring;
  builds?: ModuleBuilds;
  editors?: EditorResolver;
  moduleSettings?: Pick<ModuleSettings, "get" | "set">;
  modules: ModuleLibrary;
  power?: Pick<ModulePower, "get" | "set">;
  sessions?: ModuleSessions;
  theme?: Pick<SystemTheme, "adopt" | "set" | "watch">;
  vault: Vault;
}

export const base = os.$context<RouterContext>();

type Service = Exclude<keyof RouterContext, "modules" | "vault">;

const UNAVAILABLE: Readonly<Record<Service, string>> = {
  access: "Module access is unavailable",
  approvals: "Module approvals are unavailable",
  artifacts: "Artifacts are unavailable",
  audit: "Activity is unavailable",
  authoring: "Module chat is unavailable",
  builds: "Module builds are unavailable",
  editors: "Artifact editors are unavailable",
  moduleSettings: "Module settings are unavailable",
  power: "Module on/off is unavailable",
  sessions: "Module sessions are unavailable",
  theme: "The system theme is unavailable",
};

type Providing<S extends Service> = RouterContext & {
  [K in S]-?: NonNullable<RouterContext[K]>;
};

function provides<S extends Service>(
  context: RouterContext,
  services: readonly S[]
): context is Providing<S> {
  return services.every((service) => context[service] !== undefined);
}

export function requires<S extends Service>(
  services: readonly S[],
  message?: string
) {
  return base.middleware(({ context, next }) => {
    if (!provides(context, services)) {
      const missing = services.filter((service) => !context[service]);
      throw new ORPCError("SERVICE_UNAVAILABLE", {
        message:
          message ?? missing.map((service) => UNAVAILABLE[service]).join(" "),
      });
    }
    return next({ context });
  });
}

export const refusals = base.middleware(async ({ next }) => {
  try {
    return await next();
  } catch (error) {
    throw refusal(error) ?? error;
  }
});

function refusal(error: unknown): ORPCError<string, unknown> | null {
  if (
    error instanceof ModuleAccessError ||
    error instanceof ModuleStoreConflictError ||
    error instanceof AuthorizationDeniedError ||
    error instanceof AuthorizationStateError ||
    error instanceof ArtifactExistsError ||
    error instanceof ArtifactInUseError ||
    error instanceof StaleContentError
  ) {
    return new ORPCError("CONFLICT", { cause: error, message: error.message });
  }
  if (
    error instanceof AuthorizationNotFoundError ||
    error instanceof ArtifactNotFoundError
  ) {
    return new ORPCError("NOT_FOUND", { cause: error, message: error.message });
  }
  if (
    error instanceof AuthorizationValidationError ||
    error instanceof InvalidArtifactInputError ||
    error instanceof FileTooLargeError
  ) {
    return new ORPCError("BAD_REQUEST", {
      cause: error,
      message: error.message,
    });
  }
  if (error instanceof ModuleSettingsError) {
    return new ORPCError("BAD_REQUEST", {
      cause: error,
      data: { problems: error.problems },
      message: error.message,
    });
  }
  return null;
}
