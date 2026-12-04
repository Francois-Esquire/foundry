import type { ThemeSnapshot } from "~/shared/theme";

export const DESKTOP_LIMITS = Object.freeze({
  maxClipboardBytes: 1_048_576,
  maxDialogFileBytes: 10 * 1024 * 1024,
  maxDialogOpenFiles: 10,
  maxDialogTotalBytes: 25 * 1024 * 1024,
  maxNotificationBodyLength: 500,
  maxNotificationRouteLength: 256,
  maxNotificationTitleLength: 120,
  notificationRateLimitMax: 5,
  notificationRateLimitWindowMs: 10_000,
});

type DesktopBridgeErrorCode =
  | "cancelled"
  | "desktop-unavailable"
  | "file-too-large"
  | "invalid-request";

export class DesktopBridgeError extends Error {
  readonly code: DesktopBridgeErrorCode;

  constructor(
    code: DesktopBridgeErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.code = code;
    this.name = "DesktopBridgeError";
  }
}

export function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DesktopBridgeError(
      "cancelled",
      "Desktop operation was cancelled"
    );
  }
}

export function desktopUnavailable(surface?: string): DesktopBridgeError {
  return new DesktopBridgeError(
    "desktop-unavailable",
    surface
      ? `Desktop surface "${surface}" is unavailable in headless mode`
      : "Desktop surface is unavailable in headless mode"
  );
}

export interface DesktopFileFilter {
  readonly extensions: readonly string[];
  readonly name: string;
}

export interface DesktopNotifyRequest {
  readonly body?: string;
  readonly installationId: string;
  readonly moduleId: string;
  readonly route?: string;
  readonly silent?: boolean;
  readonly title: string;
}

interface DesktopNotifyResult {
  readonly delivered: boolean;
  readonly id: string;
}

export interface DesktopOpenDialogRequest {
  readonly accept?: readonly DesktopFileFilter[];
  readonly maxBytes: number;
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
  readonly multiple: boolean;
  readonly title?: string;
}

export interface DesktopDialogFile {
  readonly contentBase64: string;
  readonly name: string;
  readonly sizeBytes: number;
}

interface DesktopOpenDialogResult {
  readonly canceled: boolean;
  readonly files: readonly DesktopDialogFile[];
}

export interface DesktopSaveDialogRequest {
  readonly accept?: readonly DesktopFileFilter[];
  readonly contentBase64: string;
  readonly suggestedName?: string;
  readonly title?: string;
}

interface DesktopSaveDialogResult {
  readonly bytesWritten: number;
  readonly canceled: boolean;
  readonly name?: string;
  readonly saved: boolean;
}

interface DesktopClipboardReadResult {
  readonly text: string;
  readonly truncated: boolean;
}

interface DesktopClipboardWriteResult {
  readonly bytesWritten: number;
  readonly written: boolean;
}

export interface DesktopThemeBridge {
  watch(signal?: AbortSignal): AsyncIterable<ThemeSnapshot>;
}

export interface DesktopNotificationsBridge {
  show(
    request: DesktopNotifyRequest,
    signal?: AbortSignal
  ): Promise<DesktopNotifyResult>;
}

export interface DesktopDialogsBridge {
  open(
    request: DesktopOpenDialogRequest,
    signal?: AbortSignal
  ): Promise<DesktopOpenDialogResult>;
  save(
    request: DesktopSaveDialogRequest,
    signal?: AbortSignal
  ): Promise<DesktopSaveDialogResult>;
}

export interface DesktopClipboardBridge {
  read(signal?: AbortSignal): Promise<DesktopClipboardReadResult>;
  write(
    text: string,
    signal?: AbortSignal
  ): Promise<DesktopClipboardWriteResult>;
}

export interface DesktopBridge {
  readonly available?: () => boolean;
  readonly clipboard?: DesktopClipboardBridge;
  readonly dialogs?: DesktopDialogsBridge;
  readonly notifications?: DesktopNotificationsBridge;
  readonly theme?: DesktopThemeBridge;
}

export function truncateUtf8(
  text: string,
  maxBytes: number
): { readonly text: string; readonly truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  let end = maxBytes;
  while (end > 0) {
    const byte = bytes[end] ?? 0;
    if (byte < 0x80 || byte >= 0xc0) {
      break;
    }
    end -= 1;
  }
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

export function createUnavailableDesktopBridge(
  reason = "No desktop surface is attached"
): DesktopBridge {
  const unavailable = (surface: string) =>
    new DesktopBridgeError("desktop-unavailable", `${surface}: ${reason}`);
  return Object.freeze({
    available: () => false,
    clipboard: {
      read: () => Promise.reject(unavailable("clipboard.read")),
      write: () => Promise.reject(unavailable("clipboard.write")),
    },
    dialogs: {
      open: () => Promise.reject(unavailable("dialog.open")),
      save: () => Promise.reject(unavailable("dialog.save")),
    },
    notifications: {
      show: () => Promise.reject(unavailable("notifications")),
    },
    theme: {
      watch(): AsyncIterable<ThemeSnapshot> {
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () => Promise.reject(unavailable("theme")),
            };
          },
        };
      },
    },
  });
}
