import { randomUUID } from "node:crypto";
import type { ThemeFeed } from "~/main/modules/theme-capability";
import { latest } from "~/main/platform/latest";
import {
  isThemeAppearance,
  isThemeMode,
  type ThemeMode,
  type ThemeSnapshot,
} from "~/shared/theme";

type RemoteDesktopMethod =
  | "clipboard.read"
  | "clipboard.write"
  | "dialogs.open"
  | "dialogs.save"
  | "notifications.show"
  | "theme.adopt"
  | "theme.set";

type RemoteDesktopFrame =
  | {
      readonly id: string;
      readonly kind: "request";
      readonly method: RemoteDesktopMethod;
      readonly params: unknown;
    }
  | {
      readonly id: string;
      readonly kind: "response";
      readonly ok: true;
      readonly result: unknown;
    }
  | {
      readonly code: string;
      readonly id: string;
      readonly kind: "response";
      readonly message: string;
      readonly ok: false;
    }
  | {
      readonly kind: "theme.snapshot";
      readonly snapshot: ThemeSnapshot;
    }
  | {
      readonly kind: "detach";
      readonly reason?: string;
    };

interface RemoteDesktopTransport {
  close(reason?: string): void;
  onClose(listener: (reason?: string) => void): () => void;
  onFrame(listener: (frame: RemoteDesktopFrame) => void): () => void;
  send(frame: RemoteDesktopFrame): void;
}

export class RemoteDesktopError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.name = "RemoteDesktopError";
  }
}

interface RemoteDesktopTheme extends ThemeFeed {
  adopt?(mode: ThemeMode | null): Promise<ThemeSnapshot>;
  set?(mode: ThemeMode): Promise<ThemeSnapshot>;
}

interface RemoteDesktopClientHandlers {
  readonly handlers: Partial<
    Record<
      RemoteDesktopMethod,
      (params: unknown, signal: AbortSignal) => Promise<unknown>
    >
  >;
  readonly onError?: (error: unknown) => void;
  readonly theme?: RemoteDesktopTheme;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

interface PendingCall {
  readonly reject: (error: Error) => void;
  readonly resolve: (value: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function isThemeSnapshot(value: unknown): value is ThemeSnapshot {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Partial<ThemeSnapshot>;
  return (
    isThemeMode(candidate.mode) &&
    isThemeAppearance(candidate.effective) &&
    Number.isSafeInteger(candidate.revision)
  );
}

export class RemoteDesktopHost {
  readonly #pending = new Map<string, PendingCall>();
  readonly #themeListeners = new Set<() => void>();
  readonly #timeoutMs: number;
  #lastDesktopThemeRevision: number | undefined;
  #latestTheme: ThemeSnapshot | undefined;
  #themeRevision = 0;
  #transport: RemoteDesktopTransport | undefined;
  #unsubClose: (() => void) | undefined;
  #unsubFrame: (() => void) | undefined;

  readonly theme: {
    adopt: (mode: ThemeMode | null) => Promise<ThemeSnapshot>;
    set: (mode: ThemeMode) => Promise<ThemeSnapshot>;
    watch: (signal?: AbortSignal) => AsyncGenerator<ThemeSnapshot, void>;
  } = {
    adopt: (mode) => this.#callTheme("theme.adopt", { mode }),
    set: (mode) => this.#callTheme("theme.set", { mode }),
    watch: (signal?: AbortSignal) => this.#watchTheme(signal),
  };

  async #callTheme(
    method: "theme.adopt" | "theme.set",
    params: unknown
  ): Promise<ThemeSnapshot> {
    const owner = this.#transport;
    const result = await this.call<unknown>(method, params);
    if (this.#transport !== owner) {
      throw new RemoteDesktopError(
        "desktop-unavailable",
        "Remote desktop client changed before the theme response was recorded"
      );
    }
    if (!isThemeSnapshot(result)) {
      throw new RemoteDesktopError(
        "protocol-error",
        `Remote desktop returned an invalid theme snapshot for ${method}`
      );
    }
    return this.#recordTheme(result);
  }

  #recordTheme(snapshot: ThemeSnapshot): ThemeSnapshot {
    const current = this.#latestTheme;
    if (
      this.#lastDesktopThemeRevision !== undefined &&
      snapshot.revision < this.#lastDesktopThemeRevision
    ) {
      return Object.freeze({
        effective: snapshot.effective,
        mode: snapshot.mode,
        revision: current?.revision ?? this.#themeRevision,
      });
    }
    this.#lastDesktopThemeRevision = snapshot.revision;
    if (
      current !== undefined &&
      current.mode === snapshot.mode &&
      current.effective === snapshot.effective
    ) {
      return current;
    }
    this.#themeRevision += 1;
    const normalized: ThemeSnapshot = Object.freeze({
      effective: snapshot.effective,
      mode: snapshot.mode,
      revision: this.#themeRevision,
    });
    this.#latestTheme = normalized;
    this.#notifyThemeListeners();
    return normalized;
  }

  #notifyThemeListeners(): void {
    for (const listener of [...this.#themeListeners]) {
      listener();
    }
  }

  async *#watchTheme(
    signal?: AbortSignal
  ): AsyncGenerator<ThemeSnapshot, void> {
    const transport = this.#transport;
    if (!transport) {
      throw new RemoteDesktopError(
        "desktop-unavailable",
        "Remote desktop client is not attached for theme.watch"
      );
    }
    if (this.#latestTheme === undefined) {
      if (signal?.aborted) {
        return;
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.#themeListeners.delete(wake);
          signal?.removeEventListener("abort", wake);
          resolve();
        };
        this.#themeListeners.add(wake);
        signal?.addEventListener("abort", wake, { once: true });
        if (
          this.#latestTheme !== undefined ||
          this.#transport !== transport ||
          signal?.aborted
        ) {
          wake();
        }
      });
    }
    if (signal?.aborted) {
      return;
    }
    if (this.#transport !== transport || this.#latestTheme === undefined) {
      throw new RemoteDesktopError(
        "desktop-unavailable",
        "Remote desktop client detached before sending a theme snapshot"
      );
    }
    yield* latest({
      read: () =>
        this.#transport === transport ? this.#latestTheme : undefined,
      same: (previous, next) => previous.revision === next.revision,
      signal,
      subscribe: (changed) => {
        this.#themeListeners.add(changed);
        return () => {
          this.#themeListeners.delete(changed);
        };
      },
    });
  }

  constructor(options: { readonly timeoutMs?: number } = {}) {
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  available(): boolean {
    return this.#transport !== undefined;
  }

  latestTheme(): ThemeSnapshot | undefined {
    return this.#latestTheme;
  }

  attach(transport: RemoteDesktopTransport): () => void {
    this.detach("Replaced by a newer desktop client");
    this.#transport = transport;
    this.#unsubFrame = transport.onFrame((frame) => {
      this.#handleFrame(frame);
    });
    this.#unsubClose = transport.onClose((reason) => {
      if (this.#transport === transport) {
        this.detach(reason ?? "Remote desktop client disconnected");
      }
    });
    return () => {
      if (this.#transport === transport) {
        this.detach("Remote desktop client detached");
      }
    };
  }

  detach(reason = "Remote desktop client detached"): void {
    const previous = this.#transport;
    this.#transport = undefined;
    this.#lastDesktopThemeRevision = undefined;
    this.#latestTheme = undefined;
    this.#unsubFrame?.();
    this.#unsubFrame = undefined;
    this.#unsubClose?.();
    this.#unsubClose = undefined;
    this.#notifyThemeListeners();
    for (const [id, entry] of this.#pending) {
      clearTimeout(entry.timer);
      entry.reject(new RemoteDesktopError("desktop-unavailable", reason));
      this.#pending.delete(id);
    }
    previous?.close(reason);
  }

  call<Result = unknown>(
    method: RemoteDesktopMethod,
    params: unknown,
    signal?: AbortSignal
  ): Promise<Result> {
    if (!this.#transport) {
      return Promise.reject(
        new RemoteDesktopError(
          "desktop-unavailable",
          `Remote desktop client is not attached for ${method}`
        )
      );
    }
    if (signal?.aborted) {
      return Promise.reject(
        new RemoteDesktopError(
          "cancelled",
          `Desktop call ${method} was aborted`
        )
      );
    }
    const id = randomUUID();
    const transport = this.#transport;
    return new Promise<Result>((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        const entry = this.#pending.get(id);
        if (!entry) {
          return;
        }
        clearTimeout(entry.timer);
        this.#pending.delete(id);
        cleanup();
        reject(
          new RemoteDesktopError(
            "cancelled",
            `Desktop call ${method} was aborted`
          )
        );
      };
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        cleanup();
        reject(
          new RemoteDesktopError(
            "timeout",
            `Remote desktop call ${method} timed out after ${this.#timeoutMs}ms`
          )
        );
      }, this.#timeoutMs);
      this.#pending.set(id, {
        reject: (error) => {
          cleanup();
          reject(error);
        },
        resolve: (value) => {
          cleanup();
          resolve(value as Result);
        },
        timer,
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        transport.send({ id, kind: "request", method, params });
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        cleanup();
        reject(
          new RemoteDesktopError(
            "desktop-unavailable",
            `Failed to deliver ${method} to remote desktop client`,
            { cause: error }
          )
        );
      }
    });
  }

  #handleFrame(frame: RemoteDesktopFrame): void {
    if (frame.kind === "theme.snapshot") {
      if (isThemeSnapshot(frame.snapshot)) {
        this.#recordTheme(frame.snapshot);
      }
      return;
    }
    if (frame.kind === "detach") {
      this.detach(frame.reason ?? "Remote desktop client detached");
      return;
    }
    if (frame.kind === "response") {
      const entry = this.#pending.get(frame.id);
      if (!entry) {
        return;
      }
      clearTimeout(entry.timer);
      this.#pending.delete(frame.id);
      if (frame.ok) {
        entry.resolve(frame.result);
      } else {
        entry.reject(new RemoteDesktopError(frame.code, frame.message));
      }
    }
  }
}

function resolveClientHandler(
  client: RemoteDesktopClientHandlers,
  method: RemoteDesktopMethod
): ((params: unknown, signal: AbortSignal) => Promise<unknown>) | undefined {
  const explicit = client.handlers[method];
  if (explicit) {
    return explicit;
  }
  if (method === "theme.adopt" && client.theme?.adopt) {
    const adopt = client.theme.adopt.bind(client.theme);
    return (params) => {
      const mode = (params as { readonly mode?: unknown } | null)?.mode;
      if (mode !== null && !isThemeMode(mode)) {
        return Promise.reject(
          new RemoteDesktopError("invalid-params", "Invalid theme mode")
        );
      }
      return adopt(mode);
    };
  }
  if (method === "theme.set" && client.theme?.set) {
    const set = client.theme.set.bind(client.theme);
    return (params) => {
      const mode = (params as { readonly mode?: unknown } | null)?.mode;
      if (!isThemeMode(mode)) {
        return Promise.reject(
          new RemoteDesktopError("invalid-params", "Invalid theme mode")
        );
      }
      return set(mode);
    };
  }
  return undefined;
}

export function connectRemoteDesktopClient(
  transport: RemoteDesktopTransport,
  client: RemoteDesktopClientHandlers
): { close(): void } {
  const controller = new AbortController();
  let closed = false;
  let unsubFrame: () => void = () => undefined;
  let unsubClose: () => void = () => undefined;

  const close = (reason = "Desktop client closed") => {
    if (closed) {
      return;
    }
    closed = true;
    controller.abort();
    unsubFrame();
    unsubClose();
    try {
      transport.send({ kind: "detach", reason });
    } catch {
      // Transport may already be closed.
    }
    try {
      transport.close(reason);
    } catch {
      // Best-effort close on broken transport.
    }
  };

  const sendFrame = (frame: RemoteDesktopFrame): boolean => {
    if (closed) {
      return false;
    }
    try {
      transport.send(frame);
      return true;
    } catch (error) {
      client.onError?.(error);
      close("Failed to send frame to remote desktop host");
      return false;
    }
  };

  unsubFrame = transport.onFrame((frame) => {
    if (frame.kind !== "request" || closed) {
      return;
    }
    const handler = resolveClientHandler(client, frame.method);
    if (!handler) {
      sendFrame({
        code: "desktop-unavailable",
        id: frame.id,
        kind: "response",
        message: `Desktop surface "${frame.method}" is not supported by this client`,
        ok: false,
      });
      return;
    }
    Promise.resolve()
      .then(() => {
        if (closed) {
          return;
        }
        return handler(frame.params, controller.signal);
      })
      .then(
        (result) => {
          sendFrame({
            id: frame.id,
            kind: "response",
            ok: true,
            result,
          });
        },
        (error: unknown) => {
          const code =
            error instanceof RemoteDesktopError
              ? error.code
              : "provider-failure";
          const message =
            error instanceof Error ? error.message : String(error);
          sendFrame({
            code,
            id: frame.id,
            kind: "response",
            message,
            ok: false,
          });
        }
      );
  });

  const { theme } = client;
  if (theme) {
    const failTheme = (error: unknown) => {
      if (closed || controller.signal.aborted) {
        return;
      }
      client.onError?.(error);
      close("Remote desktop theme provider failed");
    };
    const pumpTheme = async () => {
      try {
        for await (const snapshot of theme.watch(controller.signal)) {
          if (!sendFrame({ kind: "theme.snapshot", snapshot })) {
            break;
          }
        }
      } catch (error) {
        failTheme(error);
      }
    };
    pumpTheme().catch(failTheme);
  }

  unsubClose = transport.onClose(() => {
    if (!closed) {
      closed = true;
      controller.abort();
      unsubFrame();
      unsubClose();
    }
  });

  return {
    close: () => {
      close();
    },
  };
}

export function createMemoryDesktopRelayPair(): {
  readonly client: RemoteDesktopTransport;
  readonly host: RemoteDesktopTransport;
} {
  let closed = false;
  const hostFrames = new Set<(frame: RemoteDesktopFrame) => void>();
  const clientFrames = new Set<(frame: RemoteDesktopFrame) => void>();
  const hostClose = new Set<(reason?: string) => void>();
  const clientClose = new Set<(reason?: string) => void>();

  const closeBoth = (reason?: string) => {
    if (closed) {
      return;
    }
    closed = true;
    for (const listener of [...hostClose]) {
      listener(reason);
    }
    for (const listener of [...clientClose]) {
      listener(reason);
    }
  };

  const deliver = (
    listeners: Set<(frame: RemoteDesktopFrame) => void>,
    frame: RemoteDesktopFrame
  ) => {
    if (closed) {
      throw new Error("Transport is closed");
    }
    const serialized = JSON.parse(JSON.stringify(frame)) as RemoteDesktopFrame;
    queueMicrotask(() => {
      if (closed) {
        return;
      }
      for (const listener of [...listeners]) {
        listener(serialized);
      }
    });
  };

  const makeSide = (
    inbound: Set<(frame: RemoteDesktopFrame) => void>,
    outbound: Set<(frame: RemoteDesktopFrame) => void>,
    closeListeners: Set<(reason?: string) => void>
  ): RemoteDesktopTransport => ({
    close: closeBoth,
    onClose(listener) {
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    onFrame(listener) {
      inbound.add(listener);
      return () => {
        inbound.delete(listener);
      };
    },
    send(frame) {
      deliver(outbound, frame);
    },
  });

  return {
    client: makeSide(clientFrames, hostFrames, clientClose),
    host: makeSide(hostFrames, clientFrames, hostClose),
  };
}
