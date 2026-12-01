import path from "node:path";
import { withAbort } from "@foundry/lib/abort";
import {
  type ModuleCapabilitySchema,
  ModuleGatewayError,
} from "@foundry/modules/gateway";
import { z } from "zod";
import {
  DESKTOP_LIMITS,
  type DesktopBridge,
  DesktopBridgeError,
  type DesktopClipboardBridge,
  type DesktopDialogsBridge,
  type DesktopNotificationsBridge,
  type DesktopThemeBridge,
  truncateUtf8,
} from "~/main/desktop/bridge";
import {
  defineUnary,
  fields,
  noConstraints,
  object,
  optional,
  portable,
  required,
  text,
  type WorksCapability,
} from "~/main/gateway/provider-kit";
import { themeCapability } from "~/main/modules/theme-capability";
import type { ThemeSnapshot } from "~/shared/theme";

export const DESKTOP_CAPABILITIES = Object.freeze({
  clipboardRead: "works.desktop.clipboard.read",
  clipboardWrite: "works.desktop.clipboard.write",
  dialogOpen: "works.desktop.dialog.open",
  dialogSave: "works.desktop.dialog.save",
  legacyTheme: "works.system.theme",
  notify: "works.desktop.notify",
  theme: "works.desktop.theme",
});

export interface DesktopCapabilitiesOptions {
  readonly now?: () => number;
  readonly rateLimit?: {
    readonly maxPerWindow?: number;
    readonly windowMs?: number;
  };
  readonly theme?: DesktopThemeBridge;
}

const FILE_EXTENSION = /^[A-Za-z0-9]{1,16}$/;
const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const RELATIVE_ROUTE = /^\/(?:[A-Za-z0-9_\-?=&.%#][A-Za-z0-9/_\-?=&.%#]*)?$/;
const FORBIDDEN_FILENAME_CHAR = /[/\\<>:"|?*]/;

function isSafeFilename(value: string): boolean {
  if (
    value.length === 0 ||
    value === "." ||
    value === ".." ||
    FORBIDDEN_FILENAME_CHAR.test(value)
  ) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) < 0x20) {
      return false;
    }
  }
  return true;
}

function sanitizeBasename(raw: string): string {
  const normalized = raw.replaceAll("\\", "/");
  const base = path.posix.basename(normalized);
  if (!base || base === "." || base === "..") {
    throw new ModuleGatewayError("invalid-input", "Invalid file name");
  }
  return base;
}

function validateBase64Content(
  contentBase64: string,
  maxBytes: number
): number {
  const compact = contentBase64.trim();
  if (compact.length === 0) {
    return 0;
  }
  if (!BASE64_PATTERN.test(compact)) {
    throw new ModuleGatewayError(
      "invalid-input",
      "contentBase64 must be valid standard base64"
    );
  }
  let padding = 0;
  if (compact.endsWith("==")) {
    padding = 2;
  } else if (compact.endsWith("=")) {
    padding = 1;
  }
  const byteLength = (compact.length * 3) / 4 - padding;
  if (byteLength > maxBytes) {
    throw new ModuleGatewayError(
      "invalid-input",
      `File content (${byteLength} bytes) exceeds the ${maxBytes}-byte limit`
    );
  }
  return byteLength;
}

function assertDesktopAvailable(bridge: DesktopBridge, surface: string): void {
  if (bridge.available?.() === false) {
    throw new ModuleGatewayError(
      "provider-failure",
      `desktop-unavailable: Desktop surface "${surface}" is unavailable`
    );
  }
}

function cancelledError(cause?: unknown): ModuleGatewayError {
  return new ModuleGatewayError(
    "cancelled",
    "Gateway request was cancelled",
    cause === undefined ? undefined : { cause }
  );
}

function assertSignalActive(signal: AbortSignal): void {
  if (signal.aborted) {
    throw cancelledError();
  }
}

function runWithSignal<T>(
  work: () => Promise<T>,
  signal: AbortSignal
): Promise<T> {
  assertSignalActive(signal);
  return withAbort(work(), signal, () => cancelledError());
}

function mapDesktopError(
  error: unknown,
  surface: string,
  signal?: AbortSignal
): never {
  if (error instanceof ModuleGatewayError) {
    throw error;
  }
  if (error instanceof DesktopBridgeError) {
    if (error.code === "cancelled") {
      throw cancelledError(error);
    }
    if (error.code === "desktop-unavailable") {
      throw new ModuleGatewayError(
        "provider-failure",
        `desktop-unavailable: ${error.message}`,
        { cause: error }
      );
    }
    throw new ModuleGatewayError("invalid-input", error.message, {
      cause: error,
    });
  }
  if (signal?.aborted) {
    throw cancelledError(error);
  }
  throw new ModuleGatewayError(
    "provider-failure",
    `Desktop ${surface} failed`,
    { cause: error }
  );
}

class SlidingWindowRateLimiter {
  readonly #history = new Map<string, number[]>();
  readonly #maxPerWindow: number;
  readonly #now: () => number;
  readonly #windowMs: number;

  constructor(options: DesktopCapabilitiesOptions = {}) {
    this.#maxPerWindow =
      options.rateLimit?.maxPerWindow ??
      DESKTOP_LIMITS.notificationRateLimitMax;
    this.#windowMs =
      options.rateLimit?.windowMs ??
      DESKTOP_LIMITS.notificationRateLimitWindowMs;
    this.#now = options.now ?? (() => Date.now());
  }

  consume(key: string): void {
    const current = this.#now();
    const cutoff = current - this.#windowMs;
    const recent = (this.#history.get(key) ?? []).filter(
      (timestamp) => timestamp > cutoff
    );
    if (recent.length >= this.#maxPerWindow) {
      this.#history.set(key, recent);
      throw new ModuleGatewayError(
        "capacity-exceeded",
        `Notification rate limit exceeded (max ${this.#maxPerWindow} per ${this.#windowMs}ms)`
      );
    }
    recent.push(current);
    this.#history.set(key, recent);
  }
}

const emptyInput = (
  capability: string
): ModuleCapabilitySchema<Record<string, never>> => ({
  description: portable({ additionalProperties: false, type: "object" }),
  parse(value) {
    if (
      typeof value !== "object" ||
      value === null ||
      Array.isArray(value) ||
      Object.keys(value).length > 0
    ) {
      throw new Error(`${capability} takes an empty input`);
    }
    return {};
  },
});

function createThemeStreamCapability(
  capability: string,
  theme: DesktopThemeBridge,
  bridge?: DesktopBridge
): WorksCapability {
  return themeCapability(
    {
      async *watch(signal?: AbortSignal): AsyncIterable<ThemeSnapshot> {
        if (bridge) {
          assertDesktopAvailable(bridge, "theme");
        }
        try {
          for await (const snapshot of theme.watch(signal)) {
            yield snapshot;
          }
        } catch (error) {
          mapDesktopError(error, "theme", signal);
        }
      },
    },
    capability
  );
}

const fileFilterSchema = z.strictObject({
  extensions: z
    .array(z.string().regex(FILE_EXTENSION, "Invalid file extension"))
    .min(1)
    .max(32),
  name: z.string().trim().min(1).max(64),
});

const fileFilterPortable = object(
  {
    extensions: portable({
      description: "Allowed lowercase/alphanumeric extensions without dots.",
      items: text("File extension without leading dot."),
      type: "array",
    }),
    name: text("Human-readable filter label."),
  },
  ["extensions", "name"]
);

const acceptPortable = portable({
  description: "Optional file type filters shown in the native dialog.",
  items: fileFilterPortable,
  type: "array",
});

function createNotifyCapability(
  bridge: DesktopBridge,
  notifications: DesktopNotificationsBridge,
  rateLimiter: SlidingWindowRateLimiter
): WorksCapability {
  const capability = DESKTOP_CAPABILITIES.notify;
  return defineUnary({
    capability,
    documentation:
      "Show a desktop notification attributed to this Module, with host rate limiting and optional click-to-focus routing.",
    input: fields({
      body: optional(
        z.string().max(DESKTOP_LIMITS.maxNotificationBodyLength),
        text("Optional notification body text.")
      ),
      route: optional(
        z
          .string()
          .max(DESKTOP_LIMITS.maxNotificationRouteLength)
          .regex(
            RELATIVE_ROUTE,
            "Route must be a relative path starting with /"
          ),
        text(
          "Optional in-module route focused when the user clicks the notification."
        )
      ),
      silent: optional(
        z.boolean(),
        portable({
          description: "Suppress notification sound when supported.",
          type: "boolean",
        })
      ),
      title: required(
        z.string().trim().min(1).max(DESKTOP_LIMITS.maxNotificationTitleLength),
        text("Notification title.")
      ),
    }),
    async invoke(input, context) {
      assertSignalActive(context.signal);
      assertDesktopAvailable(bridge, "notifications");
      rateLimiter.consume(context.principal.installationId);
      try {
        const result = await runWithSignal(
          () =>
            notifications.show(
              {
                ...(input.body === undefined ? {} : { body: input.body }),
                installationId: context.principal.installationId,
                moduleId: context.principal.moduleId,
                ...(input.route === undefined ? {} : { route: input.route }),
                ...(input.silent === undefined ? {} : { silent: input.silent }),
                title: input.title,
              },
              context.signal
            ),
          context.signal
        );
        assertSignalActive(context.signal);
        return result;
      } catch (error) {
        mapDesktopError(error, "notifications", context.signal);
      }
    },
    output: object(
      {
        delivered: portable({
          description: "Whether the desktop host displayed the notification.",
          type: "boolean",
        }),
        id: text("Host notification identifier."),
      },
      ["delivered", "id"]
    ),
    policy: noConstraints(
      capability,
      "notify",
      `${capability} takes no constraints`
    ),
  });
}

function createDialogOpenCapability(
  bridge: DesktopBridge,
  dialogs: DesktopDialogsBridge
): WorksCapability {
  const capability = DESKTOP_CAPABILITIES.dialogOpen;
  return defineUnary({
    capability,
    documentation:
      "Open a native file picker and return bounded file contents (basename and base64 bytes) without exposing host filesystem paths.",
    input: fields({
      accept: optional(z.array(fileFilterSchema).max(16), acceptPortable),
      maxBytes: optional(
        z.number().int().positive().max(DESKTOP_LIMITS.maxDialogFileBytes),
        portable({
          description: "Optional per-file byte limit (capped by host policy).",
          type: "integer",
        })
      ),
      multiple: optional(
        z.boolean(),
        portable({
          description:
            "Allow selecting multiple files (capped by host policy).",
          type: "boolean",
        })
      ),
      title: optional(
        z.string().trim().min(1).max(120),
        text("Optional dialog window title.")
      ),
    }),
    async invoke(input, context) {
      assertSignalActive(context.signal);
      assertDesktopAvailable(bridge, "dialog.open");
      const maxBytes = Math.min(
        input.maxBytes ?? DESKTOP_LIMITS.maxDialogFileBytes,
        DESKTOP_LIMITS.maxDialogFileBytes
      );
      const multiple = input.multiple ?? false;
      const maxFiles = multiple ? DESKTOP_LIMITS.maxDialogOpenFiles : 1;
      try {
        const result = await runWithSignal(
          () =>
            dialogs.open(
              {
                ...(input.accept === undefined ? {} : { accept: input.accept }),
                maxBytes,
                maxFiles,
                maxTotalBytes: DESKTOP_LIMITS.maxDialogTotalBytes,
                multiple,
                ...(input.title === undefined ? {} : { title: input.title }),
              },
              context.signal
            ),
          context.signal
        );
        assertSignalActive(context.signal);
        if (result.canceled) {
          return { canceled: true, files: [] };
        }
        if (result.files.length > maxFiles) {
          throw new ModuleGatewayError(
            "invalid-input",
            `Selected ${result.files.length} files, exceeding limit of ${maxFiles}`
          );
        }
        let totalBytes = 0;
        const files = result.files.map((file) => {
          const decodedBytes = validateBase64Content(
            file.contentBase64,
            maxBytes
          );
          totalBytes += decodedBytes;
          if (totalBytes > DESKTOP_LIMITS.maxDialogTotalBytes) {
            throw new ModuleGatewayError(
              "invalid-input",
              `Selected files exceed the ${DESKTOP_LIMITS.maxDialogTotalBytes}-byte total limit`
            );
          }
          return {
            contentBase64: file.contentBase64.trim(),
            name: sanitizeBasename(file.name),
            sizeBytes: decodedBytes,
          };
        });
        return { canceled: false, files };
      } catch (error) {
        mapDesktopError(error, "dialog.open", context.signal);
      }
    },
    output: object(
      {
        canceled: portable({
          description:
            "True if the user dismissed the dialog without choosing files.",
          type: "boolean",
        }),
        files: portable({
          description:
            "Selected files (basename and base64 bytes; no host paths).",
          items: object(
            {
              contentBase64: text("Base64-encoded file bytes."),
              name: text("Selected file basename."),
              sizeBytes: portable({
                description: "Decoded file size in bytes.",
                type: "integer",
              }),
            },
            ["contentBase64", "name", "sizeBytes"]
          ),
          type: "array",
        }),
      },
      ["canceled", "files"]
    ),
    policy: noConstraints(
      capability,
      "open",
      `${capability} takes no constraints`
    ),
  });
}

function createDialogSaveCapability(
  bridge: DesktopBridge,
  dialogs: DesktopDialogsBridge
): WorksCapability {
  const capability = DESKTOP_CAPABILITIES.dialogSave;
  return defineUnary({
    capability,
    documentation:
      "Open a native save dialog and write bounded base64 bytes chosen by the Module without exposing host filesystem paths.",
    input: fields({
      accept: optional(z.array(fileFilterSchema).max(16), acceptPortable),
      contentBase64: required(
        z.string(),
        text("Base64-encoded bytes to save (bounded by host policy).")
      ),
      suggestedName: optional(
        z
          .string()
          .trim()
          .min(1)
          .max(120)
          .refine(
            isSafeFilename,
            "suggestedName must be a plain file name without path separators"
          ),
        text("Suggested file basename.")
      ),
      title: optional(
        z.string().trim().min(1).max(120),
        text("Optional dialog window title.")
      ),
    }),
    async invoke(input, context) {
      assertSignalActive(context.signal);
      assertDesktopAvailable(bridge, "dialog.save");
      validateBase64Content(
        input.contentBase64,
        DESKTOP_LIMITS.maxDialogFileBytes
      );
      try {
        const result = await runWithSignal(
          () =>
            dialogs.save(
              {
                ...(input.accept === undefined ? {} : { accept: input.accept }),
                contentBase64: input.contentBase64.trim(),
                ...(input.suggestedName === undefined
                  ? {}
                  : { suggestedName: input.suggestedName }),
                ...(input.title === undefined ? {} : { title: input.title }),
              },
              context.signal
            ),
          context.signal
        );
        assertSignalActive(context.signal);
        if (result.canceled || !result.saved) {
          return { bytesWritten: 0, canceled: true, saved: false };
        }
        return {
          bytesWritten: result.bytesWritten,
          canceled: false,
          ...(result.name === undefined
            ? {}
            : { name: sanitizeBasename(result.name) }),
          saved: true,
        };
      } catch (error) {
        mapDesktopError(error, "dialog.save", context.signal);
      }
    },
    output: object(
      {
        bytesWritten: portable({
          description: "Number of bytes written to disk.",
          type: "integer",
        }),
        canceled: portable({
          description: "True if the user canceled saving.",
          type: "boolean",
        }),
        name: text("Saved file basename (never a full host path)."),
        saved: portable({
          description: "Whether the file was written.",
          type: "boolean",
        }),
      },
      ["bytesWritten", "canceled", "saved"]
    ),
    policy: noConstraints(
      capability,
      "save",
      `${capability} takes no constraints`
    ),
  });
}

function createClipboardReadCapability(
  bridge: DesktopBridge,
  clipboard: DesktopClipboardBridge
): WorksCapability {
  const capability = DESKTOP_CAPABILITIES.clipboardRead;
  return defineUnary({
    capability,
    documentation:
      "Read plain text from the desktop clipboard (bounded by host size limits; gated separately from clipboard.write).",
    input: emptyInput(capability),
    async invoke(_input, context) {
      assertSignalActive(context.signal);
      assertDesktopAvailable(bridge, "clipboard.read");
      try {
        const result = await runWithSignal(
          () => clipboard.read(context.signal),
          context.signal
        );
        assertSignalActive(context.signal);
        const bounded = truncateUtf8(
          result.text,
          DESKTOP_LIMITS.maxClipboardBytes
        );
        return {
          text: bounded.text,
          truncated: result.truncated || bounded.truncated,
        };
      } catch (error) {
        mapDesktopError(error, "clipboard.read", context.signal);
      }
    },
    output: object(
      {
        text: text("Plain text currently on the clipboard."),
        truncated: portable({
          description: "True if clipboard text exceeded the host byte cap.",
          type: "boolean",
        }),
      },
      ["text", "truncated"]
    ),
    policy: noConstraints(
      capability,
      "read",
      `${capability} takes no constraints`
    ),
  });
}

function createClipboardWriteCapability(
  bridge: DesktopBridge,
  clipboard: DesktopClipboardBridge
): WorksCapability {
  const capability = DESKTOP_CAPABILITIES.clipboardWrite;
  return defineUnary({
    capability,
    documentation:
      "Write bounded plain text to the desktop clipboard (gated separately from clipboard.read).",
    input: fields({
      text: required(z.string(), text("Plain text to place on the clipboard.")),
    }),
    async invoke(input, context) {
      assertSignalActive(context.signal);
      assertDesktopAvailable(bridge, "clipboard.write");
      const bytes = Buffer.byteLength(input.text, "utf8");
      if (bytes > DESKTOP_LIMITS.maxClipboardBytes) {
        throw new ModuleGatewayError(
          "invalid-input",
          `Clipboard text (${bytes} bytes) exceeds the ${DESKTOP_LIMITS.maxClipboardBytes}-byte limit`
        );
      }
      try {
        const result = await runWithSignal(
          () => clipboard.write(input.text, context.signal),
          context.signal
        );
        assertSignalActive(context.signal);
        return result;
      } catch (error) {
        mapDesktopError(error, "clipboard.write", context.signal);
      }
    },
    output: object(
      {
        bytesWritten: portable({
          description: "UTF-8 byte length written to the clipboard.",
          type: "integer",
        }),
        written: portable({
          description: "Whether the desktop clipboard was updated.",
          type: "boolean",
        }),
      },
      ["bytesWritten", "written"]
    ),
    policy: noConstraints(
      capability,
      "write",
      `${capability} takes no constraints`
    ),
  });
}

export function desktopCapabilities(
  bridge: DesktopBridge,
  options: DesktopCapabilitiesOptions = {}
): readonly WorksCapability[] {
  const capabilities: WorksCapability[] = [];
  const rateLimiter = new SlidingWindowRateLimiter(options);

  const standaloneTheme =
    options.theme !== undefined &&
    (bridge.theme === undefined || bridge.available?.() === false)
      ? options.theme
      : undefined;

  if (standaloneTheme !== undefined) {
    capabilities.push(
      createThemeStreamCapability(DESKTOP_CAPABILITIES.theme, standaloneTheme),
      createThemeStreamCapability(
        DESKTOP_CAPABILITIES.legacyTheme,
        standaloneTheme
      )
    );
  } else if (bridge.theme) {
    capabilities.push(
      createThemeStreamCapability(
        DESKTOP_CAPABILITIES.theme,
        bridge.theme,
        bridge
      )
    );
    if (bridge.available?.() !== false) {
      capabilities.push(
        createThemeStreamCapability(
          DESKTOP_CAPABILITIES.legacyTheme,
          bridge.theme,
          bridge
        )
      );
    }
  }
  if (bridge.notifications) {
    capabilities.push(
      createNotifyCapability(bridge, bridge.notifications, rateLimiter)
    );
  }
  if (bridge.dialogs) {
    capabilities.push(
      createDialogOpenCapability(bridge, bridge.dialogs),
      createDialogSaveCapability(bridge, bridge.dialogs)
    );
  }
  if (bridge.clipboard) {
    capabilities.push(
      createClipboardReadCapability(bridge, bridge.clipboard),
      createClipboardWriteCapability(bridge, bridge.clipboard)
    );
  }
  return capabilities;
}
