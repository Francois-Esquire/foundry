import {
  type ArtifactEntryClient,
  type ArtifactEntryClientOptions,
  createArtifactEntryClient,
  safeRelativePath,
} from "@foundry/agentic-kit/draft";
import {
  createModuleGatewayClient,
  GatewayRelayError,
  type ModuleGatewayClient,
} from "@foundry/agentic-kit/view";
import type { SaveAnswer, SavedBase, WatchEvent } from "../draft";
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

export class ArtifactWorkbookHost implements WorkbookHost {
  readonly #client: ArtifactEntryClient;

  constructor(
    gateway: ModuleGatewayClient = createModuleGatewayClient(),
    options: ArtifactEntryClientOptions = {}
  ) {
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
    const retentionKey =
      options?.request === undefined
        ? `save:${binding}\0${expectedContentId ?? ""}\0${digest}\0${text}`
        : undefined;
    try {
      return await this.#client.save(
        {
          expectedContentId,
          expectedDigest: digest,
          request: options?.request,
          retentionKey,
          retry: options?.retry,
          target: { binding },
          text,
        },
        signal
      );
    } catch (error) {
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
    const retentionKey =
      options?.request === undefined ? `create:${text}` : undefined;
    const created = await this.#client.create(
      {
        content: text,
        mime: WORKBOOK_MIME,
        name: "Untitled workbook",
        path: "untitled.workbook.json",
        request: options?.request,
        retentionKey,
      },
      signal
    );
    if (!created.binding) {
      throw new Error("Created workbook did not return a binding");
    }
    return created.binding;
  }

  async createCopy(
    name: string,
    text: string,
    signal: AbortSignal,
    options?: CreateWorkbookOptions
  ): Promise<SavedCopyResult> {
    const cleanName = name.trim() || "Workbook copy";
    const path = safeRelativePath(cleanName, WORKBOOK_MIME);
    const retentionKey =
      options?.request === undefined
        ? `copy:${cleanName}\0${path}\0${text}`
        : undefined;
    const created = await this.#client.create(
      {
        content: text,
        mime: WORKBOOK_MIME,
        name: cleanName,
        path,
        request: options?.request,
        retentionKey,
      },
      signal
    );
    return {
      artifactId: created.artifactId,
      name: cleanName,
      path: created.path,
    };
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
