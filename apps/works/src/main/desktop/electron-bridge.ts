import { randomUUID } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type BrowserWindow,
  Notification as ElectronNotification,
  clipboard as electronClipboard,
  dialog as electronDialog,
} from "electron";
import {
  DESKTOP_LIMITS,
  type DesktopBridge,
  DesktopBridgeError,
  type DesktopDialogFile,
  type DesktopFileFilter,
  type DesktopNotifyRequest,
  type DesktopOpenDialogRequest,
  type DesktopSaveDialogRequest,
  type DesktopThemeBridge,
  desktopUnavailable,
  truncateUtf8,
} from "./bridge";

interface ElectronNotificationInstance {
  on(event: "click", listener: () => void): unknown;
  show(): void;
}

interface ElectronNotificationConstructor {
  isSupported(): boolean;
  new (options: {
    readonly body?: string;
    readonly silent?: boolean;
    readonly title: string;
  }): ElectronNotificationInstance;
}

export interface ElectronDesktopRuntime {
  readonly clipboard: Pick<typeof electronClipboard, "readText" | "writeText">;
  readonly dialog: Pick<
    typeof electronDialog,
    "showOpenDialog" | "showSaveDialog"
  >;
  readonly Notification: ElectronNotificationConstructor;
}

interface ElectronDesktopBridgeOptions {
  readonly onNotificationClick?: (target: {
    readonly moduleId: string;
    readonly route?: string;
  }) => void;
  readonly parentWindow?: () => BrowserWindow | undefined;
  readonly runtime?: ElectronDesktopRuntime;
  readonly theme: DesktopThemeBridge;
}

function toElectronFilters(
  accept: readonly DesktopFileFilter[] | undefined
): { extensions: string[]; name: string }[] | undefined {
  if (!accept || accept.length === 0) {
    return undefined;
  }
  return accept.map((filter) => ({
    extensions: [...filter.extensions],
    name: filter.name,
  }));
}

async function readSelectedFiles(
  filePaths: readonly string[],
  request: DesktopOpenDialogRequest
): Promise<readonly DesktopDialogFile[]> {
  if (filePaths.length > request.maxFiles) {
    throw new DesktopBridgeError(
      "invalid-request",
      `Selected ${filePaths.length} files, exceeding limit of ${request.maxFiles}`
    );
  }
  const files: DesktopDialogFile[] = [];
  let totalBytes = 0;
  for (const filePath of filePaths) {
    const info = await stat(filePath);
    if (!info.isFile()) {
      throw new DesktopBridgeError(
        "invalid-request",
        `Selected item "${path.basename(filePath)}" is not a regular file`
      );
    }
    if (info.size > request.maxBytes) {
      throw new DesktopBridgeError(
        "file-too-large",
        `File "${path.basename(filePath)}" exceeds the ${request.maxBytes}-byte limit`
      );
    }
    totalBytes += info.size;
    if (totalBytes > request.maxTotalBytes) {
      throw new DesktopBridgeError(
        "file-too-large",
        `Selected files exceed the ${request.maxTotalBytes}-byte total limit`
      );
    }
    const content = await readFile(filePath);
    if (content.byteLength > request.maxBytes) {
      throw new DesktopBridgeError(
        "file-too-large",
        `File "${path.basename(filePath)}" exceeded the ${request.maxBytes}-byte limit while reading`
      );
    }
    files.push({
      contentBase64: content.toString("base64"),
      name: path.basename(filePath),
      sizeBytes: content.byteLength,
    });
  }
  return files;
}

export function createElectronDesktopBridge(
  options: ElectronDesktopBridgeOptions
): DesktopBridge {
  const runtime: ElectronDesktopRuntime = options.runtime ?? {
    clipboard: electronClipboard,
    dialog: electronDialog,
    Notification: ElectronNotification,
  };
  const focusParent = () => {
    const window = options.parentWindow?.();
    if (!window || window.isDestroyed()) {
      return;
    }
    if (window.isMinimized()) {
      window.restore();
    }
    window.show();
    window.focus();
  };

  return Object.freeze({
    available: () => true,
    clipboard: {
      read: async () => {
        const raw = await runtime.clipboard.readText();
        return truncateUtf8(raw, DESKTOP_LIMITS.maxClipboardBytes);
      },
      write: async (text: string) => {
        const bytesWritten = Buffer.byteLength(text, "utf8");
        if (bytesWritten > DESKTOP_LIMITS.maxClipboardBytes) {
          throw new DesktopBridgeError(
            "file-too-large",
            `Clipboard text exceeds the ${DESKTOP_LIMITS.maxClipboardBytes}-byte limit`
          );
        }
        await runtime.clipboard.writeText(text);
        return { bytesWritten, written: true };
      },
    },
    dialogs: {
      open: async (request: DesktopOpenDialogRequest) => {
        const parent = options.parentWindow?.();
        const filters = toElectronFilters(request.accept);
        const dialogOptions = {
          ...(filters ? { filters } : {}),
          properties: request.multiple
            ? (["openFile", "multiSelections"] as (
                | "openFile"
                | "multiSelections"
              )[])
            : (["openFile"] as ("openFile" | "multiSelections")[]),
          ...(request.title ? { title: request.title } : {}),
        };
        const result =
          parent && !parent.isDestroyed()
            ? await runtime.dialog.showOpenDialog(parent, dialogOptions)
            : await runtime.dialog.showOpenDialog(dialogOptions);
        if (result.canceled || result.filePaths.length === 0) {
          return { canceled: true, files: [] };
        }
        const files = await readSelectedFiles(result.filePaths, request);
        return { canceled: false, files };
      },
      save: async (request: DesktopSaveDialogRequest) => {
        const parent = options.parentWindow?.();
        const filters = toElectronFilters(request.accept);
        const dialogOptions = {
          ...(request.suggestedName
            ? { defaultPath: request.suggestedName }
            : {}),
          ...(filters ? { filters } : {}),
          ...(request.title ? { title: request.title } : {}),
        };
        const result =
          parent && !parent.isDestroyed()
            ? await runtime.dialog.showSaveDialog(parent, dialogOptions)
            : await runtime.dialog.showSaveDialog(dialogOptions);
        if (result.canceled || !result.filePath) {
          return { bytesWritten: 0, canceled: true, saved: false };
        }
        const bytes = Buffer.from(request.contentBase64, "base64");
        await writeFile(result.filePath, bytes);
        return {
          bytesWritten: bytes.byteLength,
          canceled: false,
          name: path.basename(result.filePath),
          saved: true,
        };
      },
    },
    notifications: {
      show: (request: DesktopNotifyRequest) => {
        if (!runtime.Notification.isSupported()) {
          return Promise.reject(desktopUnavailable("notifications"));
        }
        const id = randomUUID();
        const notification = new runtime.Notification({
          ...(request.body === undefined ? {} : { body: request.body }),
          ...(request.silent === undefined ? {} : { silent: request.silent }),
          title: request.title,
        });
        notification.on("click", () => {
          focusParent();
          options.onNotificationClick?.({
            moduleId: request.moduleId,
            ...(request.route === undefined ? {} : { route: request.route }),
          });
        });
        notification.show();
        return Promise.resolve({ delivered: true, id });
      },
    },
    theme: options.theme,
  });
}
