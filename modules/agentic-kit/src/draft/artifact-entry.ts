import { GatewayRelayError, type ModuleGatewayClient } from "../view/gateway";
import type { SaveAnswer, SavedBase, WatchEvent } from "./draft";
import {
  type ArtifactEntryClient,
  type ArtifactEntryClientOptions,
  type ArtifactListPage,
  type ArtifactTarget,
  type ArtifactWatchUpdate,
  type BoundArtifact,
  type CreatedArtifact,
  type ReadEntryResult,
  safeRelativePath,
} from "./types";

interface ReadChunk {
  readonly bytes: number;
  readonly data: string;
  readonly digest: string;
  readonly mime: string | null;
  readonly next: number | null;
  readonly offset: number;
}

const DEFAULT_READ_ATTEMPTS = 3;
const DEFAULT_MAX_READ_BYTES = 10 * 1024 * 1024;
const DEFAULT_RECONNECT_MS = 1000;

const TERMINAL_WATCH_CODES = new Set([
  "unauthorized",
  "unknown-alias",
  "unknown-capability",
  "stale-runtime",
  "cancelled",
]);

function defaultReconnectDelay(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, DEFAULT_RECONNECT_MS);
    signal.addEventListener("abort", done, { once: true });
  });
}

function decodeBase64(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function buildWatchQuery(
  target: ArtifactTarget,
  after: SavedBase | null
): URLSearchParams {
  const query = new URLSearchParams();
  if ("binding" in target) {
    query.set("binding", target.binding);
  } else {
    query.set("artifactId", target.artifactId);
    if (target.path) {
      query.set("path", target.path);
    }
  }
  if (after) {
    query.set("contentId", after.contentId);
    query.set("digest", after.digest);
  }
  return query;
}

function targetPayload(target: ArtifactTarget): Record<string, string> {
  if ("binding" in target) {
    return { binding: target.binding };
  }
  return target.path
    ? { artifactId: target.artifactId, path: target.path }
    : { artifactId: target.artifactId };
}

async function readOnce(
  gateway: ModuleGatewayClient,
  readAlias: string,
  target: ArtifactTarget,
  maxBytes: number,
  signal?: AbortSignal
): Promise<ReadEntryResult | null> {
  signal?.throwIfAborted();
  const first = await gateway.callArtifact<ReadChunk>(
    readAlias,
    { ...targetPayload(target), offset: 0 },
    signal
  );
  if (first.bytes > maxBytes) {
    throw new GatewayRelayError(
      "too-large",
      `Artifact entry (${String(first.bytes)} bytes) exceeds limit`
    );
  }

  const { bytes: totalBytes, digest, mime } = first;
  const buffer = new Uint8Array(totalBytes);
  let chunk: ReadChunk = first;
  let offset = 0;

  for (;;) {
    const decoded = decodeBase64(chunk.data);
    if (offset + decoded.length > buffer.length) {
      return null;
    }
    buffer.set(decoded, offset);
    offset += decoded.length;

    if (chunk.next === null) {
      return offset === totalBytes
        ? {
            bytes: buffer,
            digest,
            mime,
            text: new TextDecoder().decode(buffer),
          }
        : null;
    }
    if (chunk.next !== offset) {
      throw new GatewayRelayError(
        "provider-failure",
        "Artifact chunks arrived out of order"
      );
    }
    signal?.throwIfAborted();
    chunk = await gateway.callArtifact<ReadChunk>(
      readAlias,
      { ...targetPayload(target), offset },
      signal
    );
    if (chunk.digest !== digest) {
      return null;
    }
  }
}

async function watchSession(
  gateway: ModuleGatewayClient,
  target: ArtifactTarget,
  initialCursor: SavedBase | null,
  onEvent: (event: ArtifactWatchUpdate) => void,
  signal: AbortSignal
): Promise<{ readonly cursor: SavedBase | null; readonly terminal: boolean }> {
  let cursor = initialCursor;
  try {
    for await (const frame of gateway.watchArtifact<WatchEvent>(
      buildWatchQuery(target, cursor),
      signal
    )) {
      if (signal.aborted) {
        return { cursor, terminal: true };
      }
      if (frame.kind === "gateway-event") {
        const { event } = frame;
        if (event.contentId && event.entry) {
          cursor = { contentId: event.contentId, digest: event.entry.digest };
        }
        onEvent(event);
      } else if (frame.kind === "gateway-error") {
        const terminal = TERMINAL_WATCH_CODES.has(frame.code);
        onEvent({
          code: frame.code,
          kind: "unavailable",
          message: terminal
            ? "Live updates are unavailable: access was denied."
            : "Live updates are disconnected. Reconnecting…",
          terminal,
        });
        return { cursor, terminal };
      }
    }
    return { cursor, terminal: false };
  } catch {
    if (signal.aborted) {
      return { cursor, terminal: true };
    }
    onEvent({
      kind: "unavailable",
      message: "Live updates are disconnected. Reconnecting…",
      terminal: false,
    });
    return { cursor, terminal: false };
  }
}

export function createArtifactEntryClient(
  gateway: ModuleGatewayClient,
  options: ArtifactEntryClientOptions = {}
): ArtifactEntryClient {
  const aliases = {
    binding: options.aliases?.binding ?? "binding",
    create: options.aliases?.create ?? "create",
    list: options.aliases?.list ?? "files",
    read: options.aliases?.read ?? "read",
    save: options.aliases?.save ?? "save",
  };
  const maxAttempts = options.maxReadAttempts ?? DEFAULT_READ_ATTEMPTS;
  const defaultMaxBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
  const defaultDelay = options.reconnectDelay ?? defaultReconnectDelay;

  return {
    create(input, signal) {
      return gateway.callArtifact<CreatedArtifact>(
        aliases.create,
        {
          content: input.content,
          ...(input.encoding ? { encoding: input.encoding } : {}),
          mime: input.mime,
          name: input.name,
          path: input.path ?? safeRelativePath(input.name, input.mime),
          request: input.request ?? crypto.randomUUID(),
        },
        signal
      );
    },

    list(cursor, signal) {
      return gateway.callArtifact<ArtifactListPage>(
        aliases.list,
        cursor ? { cursor } : {},
        signal
      );
    },

    async readAll(target, readOptions = {}) {
      const maxBytes = readOptions.maxBytes ?? defaultMaxBytes;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const result = await readOnce(
          gateway,
          aliases.read,
          target,
          maxBytes,
          readOptions.signal
        );
        if (result) {
          return result;
        }
      }
      throw new GatewayRelayError(
        "concurrent-change",
        "The artifact kept changing while it was read"
      );
    },

    resolveBinding(binding, resolveOptions = {}) {
      return gateway.callArtifact<BoundArtifact>(
        aliases.binding,
        {
          binding,
          ...(resolveOptions.refresh ? { refresh: true } : {}),
        },
        resolveOptions.signal
      );
    },

    save(input, signal) {
      return gateway.callArtifact<SaveAnswer>(
        aliases.save,
        {
          ...targetPayload(input.target),
          ...(input.expectedContentId
            ? { expectedContentId: input.expectedContentId }
            : {}),
          expectedDigest: input.expectedDigest,
          request: input.request ?? crypto.randomUUID(),
          ...(input.retry ? { retry: true } : {}),
          text: input.text,
        },
        signal
      );
    },

    async watch(target, after, onEvent, watchOptions) {
      const { signal } = watchOptions;
      const delay = watchOptions.reconnectDelay ?? defaultDelay;
      let cursor = after;

      while (!signal.aborted) {
        const result = await watchSession(
          gateway,
          target,
          cursor,
          onEvent,
          signal
        );
        ({ cursor } = result);
        if (result.terminal || signal.aborted) {
          return;
        }
        await delay(signal);
      }
    },
  };
}
