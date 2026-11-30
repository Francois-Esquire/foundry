import { modulesRouter } from "./modules";
import { runtimeRouter } from "./runtime";
import { themeRouter } from "./theme";
import { vaultRouter } from "./vault";

export const router = {
  modules: modulesRouter,
  runtime: runtimeRouter,
  theme: themeRouter,
  vault: vaultRouter,
};

export type AppRouter = typeof router;
