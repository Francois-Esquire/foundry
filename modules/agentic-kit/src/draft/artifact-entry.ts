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
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const bound = await resolveBinding(binding, {
        refresh: attempt > 1 || Boolean(readOptions.refresh),
        signal: readOptions.signal,
      });
      const entry = await readAll(
        { binding },
        { maxBytes: readOptions.maxBytes, signal: readOptions.signal }
      );
      if (entry.digest !== bound.entry.digest) {
        continue;
      }
      const verified = await resolveBinding(binding, {
        refresh: true,
        signal: readOptions.signal,
      });
      if (
        verified.contentId !== bound.contentId ||
        verified.entry.digest !== entry.digest
      ) {
        continue;
      }
      if (expectedContentId && verified.contentId !== expectedContentId) {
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

    openBoundEntry(binding, readOptions = {}) {
      return loadBoundEntry(binding, undefined, readOptions);
    },

    readAll,

    reloadBoundEntry(binding, expectedContentId, readOptions = {}) {
      return loadBoundEntry(binding, expectedContentId, {
        ...readOptions,
        refresh: true,
      });
    },

    resolveBinding,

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
