import { homedir } from "node:os";
import path from "node:path";
import {
  FOUNDRY_ROOT_DIR,
  FOUNDRY_ROOT_ENV,
  resolveFoundryPaths,
} from "@foundry/core/paths";
import { Models } from "@foundry.sh/marbles/lib";
import { app, BrowserWindow, dialog } from "electron";
import { registerRpcTransport } from "./api/transport";
import { openWorksAuthorization } from "./authorization";
import { createElectronDesktopBridge } from "./desktop/electron-bridge";
import { vaultAuthoringModels } from "./modules/authoring/models";
import {
  registerModuleProtocol,
  registerModuleScheme,
} from "./modules/runtime/protocol";
import { QuitWindows, registerQuitCleanup } from "./quit";
import { electronNativeTheme } from "./system/native-theme";
import { systemTheme } from "./system/theme";
import { openAppVault } from "./vault/safe-storage";
import { createMainWindow, themeBackground } from "./window";
import { registerWindowIpc } from "./window-ipc";
import { composeWorks } from "./works";

registerModuleScheme();

app
  .whenReady()
  .then(async () => {
    const userData = app.getPath("userData");
    const print = (line: string) => {
      process.stderr.write(`${line}\n`);
    };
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
    const models = new Models();
    const routes = vaultAuthoringModels(models, vault);
    const { modules: moduleRoot } = resolveFoundryPaths(
      path.resolve(
        process.env[FOUNDRY_ROOT_ENV] || path.join(homedir(), FOUNDRY_ROOT_DIR)
      ),
      path.sep
    );
    const desktop = createElectronDesktopBridge({
      parentWindow: () =>
        BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0],
      theme: systemTheme,
    });
    const works = await composeWorks({
      authority: worksAuthorization,
      desktop,
      models,
      moduleRoot,
      print,
      routes,
      userData,
      vault,
    });
    const quitWindows = new QuitWindows<BrowserWindow>((window) => {
      const choice = dialog.showMessageBoxSync(window, {
        buttons: ["Keep editing", "Close anyway"],
        cancelId: 0,
        defaultId: 0,
        detail:
          "Unsaved changes in an open editor are lost if you close now. Module source drafts stay on this device until you save them.",
        message: "Works has unsaved changes.",
        title: "Unsaved changes",
        type: "warning",
      });
      return choice === 1;
    });
    const openMainWindow = () => quitWindows.track(createMainWindow());
    registerModuleProtocol(works.rpc.sessions);
    registerQuitCleanup(
      app,
      [
        ...works.stages,
        [
          {
            shutdown: () => {
              stopThemeSync();
              systemTheme.close();
              worksAuthorization.close();
              return Promise.resolve();
            },
          },
        ],
      ],
      (reason) => {
        print(`Module runtime cleanup failed: ${String(reason)}`);
      },
      () => quitWindows.confirmQuit()
    );
    registerRpcTransport({ ...works.rpc, theme: systemTheme, vault });
    registerWindowIpc();
    openMainWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        openMainWindow();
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
