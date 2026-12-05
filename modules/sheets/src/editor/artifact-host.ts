import {
  type ArtifactEntryClient,
  type ArtifactEntryClientOptions,
  createArtifactEntryClient,
  safeRelativePath,
} from "@foundry/agentic-kit/draft";
import type { RelayEvent } from "@foundry/agentic-kit/program";
import {
  defaultGatewayClient,
  GatewayRelayError,
  type ModuleGatewayClient,
} from "@foundry/agentic-kit/view";
import type { SaveAnswer, SavedBase, WatchEvent } from "../draft";
import { serverSentEvents } from "../events";
import { WorkbookError } from "../workbook/errors";
import { WORKBOOK_MAX_BYTES, WORKBOOK_MIME } from "../workbook/file";
import type {
  CreateWorkbookOptions,
  OpenWorkbook,
  ReadWorkbookOptions,
  ReferenceArtifactContent,
  ReferenceArtifactSummary,
  SavedCopyResult,
  SaveWorkbookOptions,
  WorkbookHost,
  WorkbookWatchUpdate,
} from "./host";

export interface ArtifactTransport {
  request(alias: string, input: unknown, signal: AbortSignal): Promise<unknown>;
  watch(query: URLSearchParams, signal: AbortSignal): Promise<Response>;
}

export const pageTransport: ArtifactTransport = {
  request: (alias, input, signal) =>
    defaultGatewayClient.callArtifact(alias, input, signal),
  watch: (query, signal) =>
    fetch(`/_module/artifacts/watch?${query}`, {
      headers: { accept: "text/event-stream" },
      signal,
    }),
};

interface PendingMutation {
  readonly key: string;
  readonly request: string;
}

function isTransport(
  source: ModuleGatewayClient | ArtifactTransport
): source is ArtifactTransport {
  return "request" in source;
}

function isRelayFrame<T>(value: unknown): value is RelayEvent<T> {
  if (typeof value !== "object" || value === null || !("kind" in value)) {
    return false;
  }
  const { kind } = value as { kind: unknown };
  return (
    kind === "gateway-event" ||
    kind === "gateway-error" ||
    kind === "gateway-complete"
  );
}

function gatewayFromTransport(
  transport: ArtifactTransport
): ModuleGatewayClient {
  const unsupported = (method: string) => () =>
    Promise.reject(new Error(`${method} is unavailable on ArtifactTransport`));
  const unsupportedStream = (method: string) => () => ({
    [Symbol.asyncIterator]: () => ({
      next: () =>
        Promise.reject(
          new Error(`${method} is unavailable on ArtifactTransport`)
        ),
    }),
  });

  return {
    callArtifact<T = unknown>(
      alias: string,
      input: unknown,
      signal?: AbortSignal
    ): Promise<T> {
      return transport.request(
        alias,
        input,
        signal ?? new AbortController().signal
      ) as Promise<T>;
    },
    cancelAgent: unsupported("cancelAgent"),
    runAgent: unsupported("runAgent"),
    streamAgent: unsupportedStream("streamAgent"),
    streamAi: unsupportedStream("streamAi"),
    async *watchArtifact<T = unknown>(
      query: URLSearchParams,
      signal?: AbortSignal
    ): AsyncIterable<RelayEvent<T>> {
      const response = await transport.watch(
        query,
        signal ?? new AbortController().signal
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        const code =
          response.status === 401 || response.status === 403
            ? "unauthorized"
            : `http-${String(response.status)}`;
        yield {
          code,
          kind: "gateway-error",
          message: `Relay stream failed (${String(response.status)})`,
        };
        return;
      }
      for await (const raw of serverSentEvents<T | RelayEvent<T>>(
        response,
        signal
      )) {
        if (isRelayFrame<T>(raw)) {
          yield raw;
        } else {
          yield { event: raw, kind: "gateway-event" };
        }
      }
    },
    watchTheme: unsupportedStream("watchTheme"),
  };
}

function isUncertainError(error: unknown): boolean {
  if (error instanceof Error && error.name === "AbortError") {
    return false;
  }
  if (error instanceof GatewayRelayError) {
    return (
      error.code === "transport-closed" ||
      error.code === "uncertain" ||
      error.code === "timeout" ||
      error.code.startsWith("http-5")
    );
  }
  return true;
}

export class ArtifactWorkbookHost implements WorkbookHost {
  readonly #client: ArtifactEntryClient;
  readonly #pendingSaves = new Map<string, PendingMutation>();
  #pendingCreate: PendingMutation | null = null;
  #pendingCopy: PendingMutation | null = null;

  constructor(
    source: ModuleGatewayClient | ArtifactTransport = defaultGatewayClient,
    options: ArtifactEntryClientOptions = {}
  ) {
    const gateway = isTransport(source) ? gatewayFromTransport(source) : source;
    this.#client = createArtifactEntryClient(gateway, {
      maxReadBytes: WORKBOOK_MAX_BYTES,
      ...options,
    });
  }

  async read(
    binding: string,
    signal: AbortSignal,
    options?: ReadWorkbookOptions
  ): Promise<OpenWorkbook> {
    try {
      const snapshot = options?.refresh
        ? await this.#client.reloadBoundEntry(
            binding,
            options.expectedContentId,
            { maxBytes: WORKBOOK_MAX_BYTES, signal }
          )
        : await this.#client.openBoundEntry(binding, {
            maxBytes: WORKBOOK_MAX_BYTES,
            refresh: true,
            signal,
          });
      return {
        base: snapshot.base,
        name: snapshot.bound.name,
        text: snapshot.text,
        writable: snapshot.bound.mode === "write",
      };
    } catch (error) {
      if (error instanceof GatewayRelayError && error.code === "too-large") {
        throw new WorkbookError("This workbook file is too large", {
          cause: error,
          code: "too-large",
        });
      }
      throw error;
    }
  }

  async save(
    binding: string,
    digest: string,
    text: string,
    signal: AbortSignal,
    expectedContentId?: string,
    options?: SaveWorkbookOptions
  ): Promise<SaveAnswer> {
    const key = `${expectedContentId ?? ""}\0${digest}\0${text}`;
    const prior = this.#pendingSaves.get(binding);
    const reusing = options?.request === undefined && prior?.key === key;
    const request =
      options?.request ?? (reusing ? prior.request : crypto.randomUUID());
    const retry = options?.retry ?? reusing;
    try {
      const answer = await this.#client.save(
        {
          expectedContentId,
          expectedDigest: digest,
          request,
          retry,
          target: { binding },
          text,
        },
        signal
      );
      this.#pendingSaves.delete(binding);
      return answer;
    } catch (error) {
      if (isUncertainError(error)) {
        this.#pendingSaves.set(binding, { key, request });
      } else {
        this.#pendingSaves.delete(binding);
      }
      if (
        error instanceof GatewayRelayError &&
        error.code === "capacity-exceeded"
      ) {
        throw new Error(
          "Not saved: the host could not send its answer. The version saved elsewhere may be too large for Sheets.",
          { cause: error }
        );
      }
      throw error;
    }
  }

  async create(
    text: string,
    signal: AbortSignal,
    options?: CreateWorkbookOptions
  ): Promise<string> {
    const reusing =
      options?.request === undefined && this.#pendingCreate?.key === text;
    const request =
      options?.request ??
      (reusing && this.#pendingCreate
        ? this.#pendingCreate.request
        : crypto.randomUUID());
    try {
      const created = await this.#client.create(
        {
          content: text,
          mime: WORKBOOK_MIME,
          name: "Untitled workbook",
          path: "untitled.workbook.json",
          request,
        },
        signal
      );
      this.#pendingCreate = null;
      if (!created.binding) {
        throw new Error("Created workbook did not return a binding");
      }
      return created.binding;
    } catch (error) {
      this.#pendingCreate = isUncertainError(error)
        ? { key: text, request }
        : null;
      throw error;
    }
  }

  async createCopy(
    name: string,
    text: string,
    signal: AbortSignal,
    options?: CreateWorkbookOptions
  ): Promise<SavedCopyResult> {
    const cleanName = name.trim() || "Workbook copy";
    const path = safeRelativePath(cleanName, WORKBOOK_MIME);
    const key = `${cleanName}\0${path}\0${text}`;
    const reusing =
      options?.request === undefined && this.#pendingCopy?.key === key;
    const request =
      options?.request ??
      (reusing && this.#pendingCopy
        ? this.#pendingCopy.request
        : crypto.randomUUID());
    try {
      const created = await this.#client.create(
        {
          content: text,
          mime: WORKBOOK_MIME,
          name: cleanName,
          path,
          request,
        },
        signal
      );
      this.#pendingCopy = null;
      return {
        artifactId: created.artifactId,
        name: cleanName,
        path: created.path,
      };
    } catch (error) {
      this.#pendingCopy = isUncertainError(error) ? { key, request } : null;
      throw error;
    }
  }

  async listReferences(
    signal: AbortSignal
  ): Promise<readonly ReferenceArtifactSummary[]> {
    const summaries: ReferenceArtifactSummary[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      signal.throwIfAborted();
      const page = await this.#client.list(cursor, signal);
      for (const item of page.items) {
        summaries.push({
          artifactId: item.artifactId,
          mime: item.entry?.mime ?? item.type,
          name: item.name,
          path: item.entry?.path ?? null,
        });
      }
      if (!page.next || seenCursors.has(page.next)) {
        break;
      }
      seenCursors.add(page.next);
      cursor = page.next;
    }
    return summaries;
  }

  async readReference(
    artifactId: string,
    signal: AbortSignal
  ): Promise<ReferenceArtifactContent> {
    try {
      const result = await this.#client.readAll(
        { artifactId },
        { maxBytes: WORKBOOK_MAX_BYTES, signal }
      );
      return {
        artifactId,
        mime: result.mime,
        name: artifactId,
        text: result.text,
      };
    } catch (error) {
      if (error instanceof GatewayRelayError && error.code === "too-large") {
        throw new WorkbookError("This reference artifact is too large", {
          cause: error,
          code: "too-large",
        });
      }
      throw error;
    }
  }

  async *watch(
    binding: string,
    after: SavedBase,
    signal: AbortSignal
  ): AsyncIterable<WorkbookWatchUpdate> {
    if (signal.aborted) {
      return;
    }
    const queue: WorkbookWatchUpdate[] = [];
    let wake: (() => void) | null = null;
    let done = false;
    let failure: unknown = null;
    const localAbort = new AbortController();
    const forwardAbort = () => localAbort.abort();
    signal.addEventListener("abort", forwardAbort, { once: true });

    const notify = () => {
      const resolve = wake;
      wake = null;
      resolve?.();
    };

    const runner = this.#client
      .watch(
        { binding },
        after,
        (event) => {
          queue.push(event as WatchEvent | WorkbookWatchUpdate);
          notify();
        },
        { signal: localAbort.signal }
      )
      .catch((error: unknown) => {
        failure = error;
      })
      .finally(() => {
        done = true;
        notify();
      });

    try {
      for (;;) {
        const next = queue.shift();
        if (next) {
          yield next;
          continue;
        }
        if (done) {
          if (failure !== null && !signal.aborted) {
            throw failure;
          }
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      localAbort.abort();
      signal.removeEventListener("abort", forwardAbort);
      await runner;
    }
  }
}
