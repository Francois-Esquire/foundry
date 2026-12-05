import { GatewayRelayError, type ModuleGatewayClient } from "../view/gateway";
import {
  defaultReconnectDelay,
  readOnce,
  targetPayload,
  watchSession,
} from "./artifact-io";
import type { SaveAnswer } from "./draft";
import {
  type ArtifactEntryClient,
  type ArtifactEntryClientOptions,
  type ArtifactListPage,
  type ArtifactTarget,
  type BoundArtifact,
  type BoundEntryReadOptions,
  type BoundEntrySnapshot,
  type CreatedArtifact,
  type ReadEntryResult,
  safeRelativePath,
} from "./types";

const DEFAULT_READ_ATTEMPTS = 3;
const DEFAULT_MAX_READ_BYTES = 10 * 1024 * 1024;

export function isUncertainOutcome(error: unknown): boolean {
  if (!(error instanceof GatewayRelayError)) {
    return true;
  }
  switch (error.code) {
    case "http-408":
    case "http-502":
    case "http-503":
    case "http-504":
    case "service-unavailable":
    case "timeout":
    case "transport-closed":
    case "uncertain":
      return true;
    default:
      return false;
  }
}

function assertExpectedContentId(
  actual: string,
  expected: string | undefined
): void {
  if (expected && actual !== expected) {
    throw new GatewayRelayError(
      "conflict",
      `Bound artifact contentId mismatch: expected "${expected}", received "${actual}"`
    );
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
  const retainedRequests = new Map<string, string>();

  function acquireRequest(
    key: string | undefined,
    explicitRequest: string | undefined
  ): { readonly request: string; readonly reused: boolean } {
    if (!key) {
      return {
        request: explicitRequest ?? crypto.randomUUID(),
        reused: false,
      };
    }
    const existing = retainedRequests.get(key);
    if (existing) {
      return { request: existing, reused: true };
    }
    const request = explicitRequest ?? crypto.randomUUID();
    retainedRequests.set(key, request);
    return { request, reused: false };
  }

  function clearIfMatching(key: string, request: string): void {
    if (retainedRequests.get(key) === request) {
      retainedRequests.delete(key);
    }
  }

  function resolveBinding(
    binding: string,
    resolveOptions: {
      readonly refresh?: boolean;
      readonly signal?: AbortSignal;
    } = {}
  ): Promise<BoundArtifact> {
    return gateway.callArtifact<BoundArtifact>(
      aliases.binding,
      {
        binding,
        ...(resolveOptions.refresh ? { refresh: true } : {}),
      },
      resolveOptions.signal
    );
  }

  async function readAll(
    target: ArtifactTarget,
    readOptions: {
      readonly maxBytes?: number;
      readonly signal?: AbortSignal;
    } = {}
  ): Promise<ReadEntryResult> {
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
  }

  async function loadBoundEntry(
    binding: string,
    expectedContentId: string | undefined,
    readOptions: BoundEntryReadOptions
  ): Promise<BoundEntrySnapshot> {
    const refresh = readOptions.refresh ?? false;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const bound = await resolveBinding(binding, {
        refresh,
        signal: readOptions.signal,
      });
      assertExpectedContentId(bound.contentId, expectedContentId);
      const entry = await readAll(
        { binding },
        { maxBytes: readOptions.maxBytes, signal: readOptions.signal }
      );
      if (entry.digest !== bound.entry.digest) {
        continue;
      }
      const verified = await resolveBinding(binding, {
        refresh,
        signal: readOptions.signal,
      });
      assertExpectedContentId(verified.contentId, expectedContentId);
      if (
        verified.contentId !== bound.contentId ||
        verified.entry.digest !== entry.digest
      ) {
        continue;
      }
      return {
        base: { contentId: verified.contentId, digest: entry.digest },
        bound: verified,
        bytes: entry.bytes,
        mime: entry.mime,
        text: entry.text,
      };
    }
    throw new GatewayRelayError(
      "concurrent-change",
      "The bound artifact changed before a consistent snapshot could be read"
    );
  }

  return {
    clearRetainedRequest(key) {
      if (key === undefined) {
        retainedRequests.clear();
      } else {
        retainedRequests.delete(key);
      }
    },

    async create(input, signal) {
      const { request } = acquireRequest(input.retentionKey, input.request);
      try {
        const created = await gateway.callArtifact<CreatedArtifact>(
          aliases.create,
          {
            content: input.content,
            ...(input.encoding ? { encoding: input.encoding } : {}),
            mime: input.mime,
            name: input.name,
            path: input.path ?? safeRelativePath(input.name, input.mime),
            request,
          },
          signal
        );
        if (input.retentionKey) {
          clearIfMatching(input.retentionKey, request);
        }
        return created;
      } catch (error) {
        if (input.retentionKey && !isUncertainOutcome(error)) {
          clearIfMatching(input.retentionKey, request);
        }
        throw error;
      }
    },

    getRetainedRequest(key) {
      return retainedRequests.get(key);
    },

    list(cursor, signal) {
      return gateway.callArtifact<ArtifactListPage>(
        aliases.list,
        cursor ? { cursor } : {},
        signal
      );
    },

    openBoundEntry(binding, readOptions = {}) {
      return loadBoundEntry(binding, undefined, readOptions);
    },

    readAll,

    reloadBoundEntry(binding, expectedContentId, readOptions = {}) {
      return loadBoundEntry(binding, expectedContentId, {
        ...readOptions,
        refresh: readOptions.refresh ?? true,
      });
    },

    resolveBinding,

    async save(input, signal) {
      const { request, reused } = acquireRequest(
        input.retentionKey,
        input.request
      );
      const retry = input.retry ?? reused;
      try {
        const answer = await gateway.callArtifact<SaveAnswer>(
          aliases.save,
          {
            ...targetPayload(input.target),
            ...(input.expectedContentId
              ? { expectedContentId: input.expectedContentId }
              : {}),
            expectedDigest: input.expectedDigest,
            request,
            ...(retry ? { retry: true } : {}),
            text: input.text,
          },
          signal
        );
        if (input.retentionKey && answer.kind !== "uncertain") {
          clearIfMatching(input.retentionKey, request);
        }
        return answer;
      } catch (error) {
        if (input.retentionKey && !isUncertainOutcome(error)) {
          clearIfMatching(input.retentionKey, request);
        }
        throw error;
      }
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
