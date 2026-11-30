import { homedir } from "node:os";
import path from "node:path";
import {
  FOUNDRY_ROOT_DIR,
  FOUNDRY_ROOT_ENV,
  resolveFoundryPaths,
} from "@foundry/core/paths";
import { app, BrowserWindow } from "electron";
import { registerRpcTransport } from "./api/transport";
import { openWorksAuthorization } from "./authorization";
import { ModuleBuilds } from "./modules/builds/controller";
import { createBuildRuntime } from "./modules/builds/runtime";
import { openLocalModuleLibrary } from "./modules/local-library";
import { ModuleSessions } from "./modules/runtime/controller";
import {
  registerModuleProtocol,
  registerModuleScheme,
} from "./modules/runtime/protocol";
import { createModuleRuntime } from "./modules/runtime/runtime";
import { registerQuitCleanup } from "./quit";
import { electronNativeTheme } from "./system/native-theme";
import { systemTheme } from "./system/theme";
import { openAppVault } from "./vault/safe-storage";
import { createMainWindow, themeBackground } from "./window";
import { registerWindowIpc } from "./window-ipc";

registerModuleScheme();

app
  .whenReady()
  .then(async () => {
    const userData = app.getPath("userData");
    await systemTheme.open({
      file: path.join(userData, "theme.json"),
      native: electronNativeTheme,
    });
    const stopThemeSync = systemTheme.subscribe(({ effective }) => {
      for (const window of BrowserWindow.getAllWindows()) {
        window.setBackgroundColor(themeBackground(effective));
      }
    });
    const worksAuthorization = await openWorksAuthorization(
      path.join(userData, "authorization.sqlite")
    );
    const vault = await openAppVault(userData, {
      authorization: worksAuthorization.authorization,
    });
    const { modules: moduleRoot } = resolveFoundryPaths(
      path.resolve(
        process.env[FOUNDRY_ROOT_ENV] || path.join(homedir(), FOUNDRY_ROOT_DIR)
      ),
      path.sep
    );
    const { library: modules, store } = await openLocalModuleLibrary(
      moduleRoot,
      userData
    );
    const builds = new ModuleBuilds(
      modules,
      await createBuildRuntime(moduleRoot)
    );
    const sessions = new ModuleSessions(
      modules,
      await createModuleRuntime(moduleRoot, store, {
        authorization: worksAuthorization.authorization,
        authorizationStore: worksAuthorization.store,
      })
    );
    registerModuleProtocol(sessions);
    registerQuitCleanup(
      app,
      [
        builds,
        sessions,
        {
          shutdown: () => {
            stopThemeSync();
            systemTheme.close();
            worksAuthorization.close();
            return Promise.resolve();
          },
        },
      ],
      (reason) => {
        process.stderr.write(
          `Module runtime cleanup failed: ${String(reason)}\n`
        );
      }
    );
    await modules.list();
    registerRpcTransport({
      builds,
      modules,
      sessions,
      theme: systemTheme,
      vault,
    });
    registerWindowIpc();
    createMainWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow();
      }
    });
  })
  .catch((error: unknown) => {
    process.stderr.write(`Foundry Works failed to start: ${String(error)}\n`);
    app.exit(1);
  });

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
