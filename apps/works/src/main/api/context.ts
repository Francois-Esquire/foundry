import { ORPCError, os } from "@orpc/server";
import type { ModuleBuilds } from "~/main/modules/builds/controller";
import type { ModuleLibrary } from "~/main/modules/library";
import type { ModuleSessions } from "~/main/modules/runtime/controller";
import type { SystemTheme } from "~/main/system/theme";
import type { Vault } from "~/main/vault/vault";

export interface RouterContext {
  builds?: ModuleBuilds;
  modules: ModuleLibrary;
  sessions?: ModuleSessions;
  theme?: Pick<SystemTheme, "adopt" | "set" | "watch">;
  vault: Vault;
}

export const base = os.$context<RouterContext>();

type Service = Exclude<keyof RouterContext, "modules" | "vault">;

const UNAVAILABLE: Readonly<Record<Service, string>> = {
  builds: "Module builds are unavailable",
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
