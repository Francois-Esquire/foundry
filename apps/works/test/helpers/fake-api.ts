import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { createRouterClient } from "@orpc/server";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import type { WorksApi, WorksClient } from "~/app/api/client";
import { router } from "~/main/api";
import type { RouterContext } from "~/main/api/context";
import type { ModuleLibrary } from "~/main/modules/library";
import { MemoryStore } from "~/main/vault/store";
import { Vault, type VaultOptions } from "~/main/vault/vault";
import { createModuleLibrary } from "./module-library";
import { unrecordedSaves } from "./source-saves";

export async function openFakeVault(
  options: VaultOptions = { env: {} }
): Promise<Vault> {
  return await Vault.open(
    { secure: new MemoryStore(), settings: new MemoryStore() },
    options
  );
}

type Services = Pick<
  RouterContext,
  | "access"
  | "approvals"
  | "artifacts"
  | "audit"
  | "authoring"
  | "builds"
  | "editors"
  | "moduleSettings"
  | "power"
  | "sessions"
  | "theme"
>;

export function fakeClient(
  vault: Vault,
  modules: ModuleLibrary = createModuleLibrary(new MemoryArtifactStore(), {
    saves: unrecordedSaves,
  }),
  services: Services = {}
): WorksClient {
  return createRouterClient(router, {
    context: { ...services, modules, vault },
  });
}

export function fakeApi(
  vault: Vault,
  modules?: ModuleLibrary,
  services?: Services
): WorksApi {
  return createTanstackQueryUtils(fakeClient(vault, modules, services));
}
