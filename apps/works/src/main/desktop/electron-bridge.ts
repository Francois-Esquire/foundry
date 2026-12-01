import { randomUUID } from "node:crypto";
import { chmod, open, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { withAbort } from "@foundry/lib/abort";
import {
  type BrowserWindow,
  Notification as ElectronNotification,
  clipboard as electronClipboard,
  dialog as electronDialog,
} from "electron";
import {
  assertNotAborted,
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

const READ_CHUNK_BYTES = 64 * 1024;

function cancelledDesktopError(cause?: unknown): DesktopBridgeError {
  return new DesktopBridgeError(
    "cancelled",
    "Desktop operation was cancelled",
    cause === undefined ? undefined : { cause }
  );
}

function awaitDesktop<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  assertNotAborted(signal);
  if (!signal) {
    return work;
  }
  return withAbort(work, signal, () => cancelledDesktopError());
}

async function readBoundedFile(
  filePath: string,
  limits: {
    readonly maxBytes: number;
    readonly maxTotalBytes: number;
    readonly remainingTotalBytes: number;
  },
  signal?: AbortSignal
): Promise<Buffer> {
  assertNotAborted(signal);
  const name = path.basename(filePath);
  const handle = await open(filePath, "r");
  try {
    assertNotAborted(signal);
    const info = await awaitDesktop(handle.stat(), signal);
    if (!info.isFile()) {
      throw new DesktopBridgeError(
        "invalid-request",
        `Selected item "${name}" is not a regular file`
      );
    }
    if (info.size > limits.maxBytes) {
      throw new DesktopBridgeError(
        "file-too-large",
        `File "${name}" exceeds the ${limits.maxBytes}-byte limit`
      );
    }
    if (info.size > limits.remainingTotalBytes) {
      throw new DesktopBridgeError(
        "file-too-large",
        `Selected files exceed the ${limits.maxTotalBytes}-byte total limit`
      );
    }

    const ceiling = Math.min(limits.maxBytes, limits.remainingTotalBytes);
    const chunks: Buffer[] = [];
    let bytesReadTotal = 0;

    for (;;) {
      assertNotAborted(signal);
      const toRead = Math.min(READ_CHUNK_BYTES, ceiling - bytesReadTotal + 1);
      const chunk = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await awaitDesktop(
        handle.read(chunk, 0, toRead, null),
        signal
      );
      if (bytesRead === 0) {
        break;
      }
      bytesReadTotal += bytesRead;
      if (bytesReadTotal > limits.maxBytes) {
        throw new DesktopBridgeError(
          "file-too-large",
          `File "${name}" exceeded the ${limits.maxBytes}-byte limit while reading`
        );
      }
      if (bytesReadTotal > limits.remainingTotalBytes) {
        throw new DesktopBridgeError(
          "file-too-large",
          `Selected files exceeded the ${limits.maxTotalBytes}-byte total limit while reading`
        );
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }

    if (chunks.length === 1 && chunks[0] !== undefined) {
      return chunks[0];
    }
    return Buffer.concat(chunks, bytesReadTotal);
  } finally {
    await handle.close();
  }
}

async function writeFileAtomically(
  filePath: string,
  bytes: Buffer,
  signal?: AbortSignal
): Promise<void> {
  assertNotAborted(signal);
  const existingMode = await stat(filePath).then(
    (info) => info.mode % 0o1000,
    () => undefined
  );
  assertNotAborted(signal);
  const tempPath = path.join(
    path.dirname(filePath),
    `.works-save-${randomUUID()}.tmp`
  );
  let committed = false;
  try {
    await writeFile(tempPath, bytes, {
      flag: "wx",
      mode: 0o600,
      ...(signal === undefined ? {} : { signal }),
    });
    assertNotAborted(signal);
    if (existingMode !== undefined) {
      await chmod(tempPath, existingMode);
      assertNotAborted(signal);
    }
    await rename(tempPath, filePath);
    committed = true;
  } catch (error) {
    if (signal?.aborted) {
      throw cancelledDesktopError(error);
    }
    throw error;
  } finally {
    if (!committed) {
      await unlink(tempPath).catch(() => undefined);
    }
  }
}

async function readSelectedFiles(
  filePaths: readonly string[],
  request: DesktopOpenDialogRequest,
  signal?: AbortSignal
): Promise<readonly DesktopDialogFile[]> {
  assertNotAborted(signal);
  if (filePaths.length > request.maxFiles) {
    throw new DesktopBridgeError(
      "invalid-request",
      `Selected ${filePaths.length} files, exceeding limit of ${request.maxFiles}`
    );
  }
  const files: DesktopDialogFile[] = [];
  let totalBytes = 0;
  for (const filePath of filePaths) {
    const content = await readBoundedFile(
      filePath,
      {
        maxBytes: request.maxBytes,
        maxTotalBytes: request.maxTotalBytes,
        remainingTotalBytes: request.maxTotalBytes - totalBytes,
      },
      signal
    );
    totalBytes += content.byteLength;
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
      read: async (signal?: AbortSignal) => {
        assertNotAborted(signal);
        const raw = await awaitDesktop(
          Promise.resolve(runtime.clipboard.readText()),
          signal
        );
        assertNotAborted(signal);
        return truncateUtf8(raw, DESKTOP_LIMITS.maxClipboardBytes);
      },
      write: async (text: string, signal?: AbortSignal) => {
        assertNotAborted(signal);
        const bytesWritten = Buffer.byteLength(text, "utf8");
        if (bytesWritten > DESKTOP_LIMITS.maxClipboardBytes) {
          throw new DesktopBridgeError(
            "file-too-large",
            `Clipboard text exceeds the ${DESKTOP_LIMITS.maxClipboardBytes}-byte limit`
          );
        }
        await awaitDesktop(
          Promise.resolve(runtime.clipboard.writeText(text)),
          signal
        );
        assertNotAborted(signal);
        return { bytesWritten, written: true };
      },
    },
    dialogs: {
      open: async (request: DesktopOpenDialogRequest, signal?: AbortSignal) => {
        assertNotAborted(signal);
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
        const result = await awaitDesktop(
          parent && !parent.isDestroyed()
            ? runtime.dialog.showOpenDialog(parent, dialogOptions)
            : runtime.dialog.showOpenDialog(dialogOptions),
          signal
        );
        assertNotAborted(signal);
        if (result.canceled || result.filePaths.length === 0) {
          return { canceled: true, files: [] };
        }
        const files = await readSelectedFiles(
          result.filePaths,
          request,
          signal
        );
        assertNotAborted(signal);
        return { canceled: false, files };
      },
      save: async (request: DesktopSaveDialogRequest, signal?: AbortSignal) => {
        assertNotAborted(signal);
        const parent = options.parentWindow?.();
        const filters = toElectronFilters(request.accept);
        const dialogOptions = {
          ...(request.suggestedName
            ? { defaultPath: request.suggestedName }
            : {}),
          ...(filters ? { filters } : {}),
          ...(request.title ? { title: request.title } : {}),
        };
        const result = await awaitDesktop(
          parent && !parent.isDestroyed()
            ? runtime.dialog.showSaveDialog(parent, dialogOptions)
            : runtime.dialog.showSaveDialog(dialogOptions),
          signal
        );
        assertNotAborted(signal);
        if (result.canceled || !result.filePath) {
          return { bytesWritten: 0, canceled: true, saved: false };
        }
        const bytes = Buffer.from(request.contentBase64, "base64");
        await writeFileAtomically(result.filePath, bytes, signal);
        return {
          bytesWritten: bytes.byteLength,
          canceled: false,
          name: path.basename(result.filePath),
          saved: true,
        };
      },
    },
    notifications: {
      show: (request: DesktopNotifyRequest, signal?: AbortSignal) => {
        if (signal?.aborted) {
          return Promise.reject(cancelledDesktopError());
        }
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
        if (signal?.aborted) {
          return Promise.reject(cancelledDesktopError());
        }
        notification.show();
        return Promise.resolve({ delivered: true, id });
      },
    },
    theme: options.theme,
  });
}
