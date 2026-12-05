import { GatewayRelayError, type ModuleGatewayClient } from "../view/gateway";
import type { SavedBase, WatchEvent } from "./draft";
import type {
  ArtifactTarget,
  ArtifactWatchUpdate,
  ReadEntryResult,
} from "./types";

interface ReadChunk {
  readonly bytes: number;
  readonly data: string;
  readonly digest: string;
  readonly mime: string | null;
  readonly next: number | null;
  readonly offset: number;
}

const DEFAULT_RECONNECT_MS = 1000;

const TERMINAL_WATCH_CODES = new Set([
  "unauthorized",
  "unknown-alias",
  "unknown-capability",
  "stale-runtime",
  "cancelled",
]);

export function defaultReconnectDelay(signal: AbortSignal): Promise<void> {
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

export function targetPayload(target: ArtifactTarget): Record<string, string> {
  if ("binding" in target) {
    return { binding: target.binding };
  }
  return target.path
    ? { artifactId: target.artifactId, path: target.path }
    : { artifactId: target.artifactId };
}

export async function readOnce(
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
    if (
      chunk.offset !== offset ||
      (chunk.next !== null && decoded.length === 0)
    ) {
      throw new GatewayRelayError(
        "provider-failure",
        "Artifact chunk did not advance the requested offset"
      );
    }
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

function unavailableUpdate(code?: string): ArtifactWatchUpdate {
  const terminal = code !== undefined && TERMINAL_WATCH_CODES.has(code);
  return {
    ...(code ? { code } : {}),
    kind: "unavailable",
    message: terminal
      ? "Live updates are unavailable: access was denied."
      : "Live updates are disconnected. Reconnecting…",
    terminal,
  };
}

export async function watchSession(
  gateway: ModuleGatewayClient,
  target: ArtifactTarget,
  initialCursor: SavedBase | null,
  onEvent: (event: ArtifactWatchUpdate) => void,
  signal: AbortSignal
): Promise<{ readonly cursor: SavedBase | null; readonly terminal: boolean }> {
  let cursor = initialCursor;
  const iterator = gateway
    .watchArtifact<WatchEvent>(buildWatchQuery(target, cursor), signal)
    [Symbol.asyncIterator]();
  try {
    for (;;) {
      let next: Awaited<ReturnType<typeof iterator.next>>;
      try {
        next = await iterator.next();
      } catch {
        if (signal.aborted) {
          return { cursor, terminal: true };
        }
        onEvent(unavailableUpdate());
        return { cursor, terminal: false };
      }
      if (next.done || signal.aborted) {
        return { cursor, terminal: signal.aborted };
      }
      const frame = next.value;
      if (frame.kind === "gateway-event") {
        const { event } = frame;
        onEvent(event);
        if (event.contentId && event.entry) {
          cursor = { contentId: event.contentId, digest: event.entry.digest };
        }
      } else if (frame.kind === "gateway-error") {
        const terminal = TERMINAL_WATCH_CODES.has(frame.code);
        onEvent(unavailableUpdate(frame.code));
        return { cursor, terminal };
      }
    }
  } finally {
    await iterator.return?.();
  }
}
