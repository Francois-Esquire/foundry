import {
  type ArtifactListPage,
  type CreatedArtifact,
  safeRelativePath,
} from "@foundry/agentic-kit/draft";
import type { RelayEvent } from "@foundry/agentic-kit/program";
import type { SaveAnswer, SavedBase, WatchEvent } from "../draft";
import { serverSentEvents } from "../events";
import { WorkbookError } from "../workbook/errors";
import { WORKBOOK_MAX_BYTES, WORKBOOK_MIME } from "../workbook/file";
import type {
  OpenWorkbook,
  ReferenceArtifactContent,
  ReferenceArtifactSummary,
  SavedCopyResult,
  WorkbookHost,
  WorkbookWatchUpdate,
} from "./host";

export interface ArtifactTransport {
  request(alias: string, input: unknown, signal: AbortSignal): Promise<unknown>;
  watch(query: URLSearchParams, signal: AbortSignal): Promise<Response>;
}

interface Bound {
  readonly contentId: string;
  readonly entry: { readonly bytes: number; readonly digest: string };
  readonly mode: string;
  readonly name: string;
}

interface Chunk {
  readonly bytes?: number;
  readonly data: string;
  readonly digest: string;
  readonly mime?: string | null;
  readonly next: number | null;
}

const READ_ATTEMPTS = 3;
const TERMINAL_WATCH_CODES = new Set([
  "unauthorized",
  "unknown-alias",
  "unknown-capability",
  "stale-runtime",
  "cancelled",
]);

export const pageTransport: ArtifactTransport = {
  request: relay,
  watch: (query, signal) =>
    fetch(`/_module/artifacts/watch?${query}`, {
      headers: { accept: "text/event-stream" },
      signal,
    }),
};

async function relay(
  alias: string,
  input: unknown,
  signal: AbortSignal
): Promise<unknown> {
  const response = await fetch("/_module/artifacts", {
    body: JSON.stringify({ alias, input }),
    headers: { "content-type": "application/json" },
    method: "POST",
    signal,
  });
  if (!response.ok) {
    throw new Error(`Artifact request failed (${String(response.status)})`);
  }
  const answer = (await response.json()) as
    | { ok: true; output: unknown }
    | { ok: false; code: string };
  if (!answer.ok) {
    throw new Error(answer.code);
  }
  return answer.output;
}

function unwrapWatchFrame(
  raw: WorkbookWatchUpdate | RelayEvent<WatchEvent>
): WorkbookWatchUpdate | "complete" {
  if (raw.kind === "gateway-complete") {
    return "complete";
  }
  if (raw.kind === "gateway-event") {
    return raw.event;
  }
  if (raw.kind === "gateway-error") {
    const terminal = TERMINAL_WATCH_CODES.has(raw.code);
    return {
      kind: "unavailable",
      message: terminal
        ? "Live updates are unavailable: access was denied. Reopen the workbook after restoring access."
        : "Live updates are disconnected. Reconnecting…",
      terminal,
    };
  }
  return raw;
}

export class ArtifactWorkbookHost implements WorkbookHost {
  readonly #transport: ArtifactTransport;

  constructor(transport: ArtifactTransport = pageTransport) {
    this.#transport = transport;
  }

  async read(binding: string, signal: AbortSignal): Promise<OpenWorkbook> {
    for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt += 1) {
      signal.throwIfAborted();
      const bound = (await this.#transport.request(
        "binding",
        { binding, refresh: true },
        signal
      )) as Bound;
      if (bound.entry.bytes > WORKBOOK_MAX_BYTES) {
        throw new WorkbookError("This workbook file is too large", {
          code: "too-large",
        });
      }
      const bytes = await this.#readEntry(binding, bound, signal);
      if (bytes) {
        return {
          base: { contentId: bound.contentId, digest: bound.entry.digest },
          name: bound.name,
          text: new TextDecoder().decode(bytes),
          writable: bound.mode === "write",
        };
      }
    }
    throw new Error("The workbook kept changing while it was read");
  }

  async save(
    binding: string,
    digest: string,
    text: string,
    signal: AbortSignal,
    expectedContentId?: string
  ): Promise<SaveAnswer> {
    try {
      return (await this.#transport.request(
        "save",
        {
          binding,
          ...(expectedContentId ? { expectedContentId } : {}),
          expectedDigest: digest,
          request: crypto.randomUUID(),
          text,
        },
        signal
      )) as SaveAnswer;
    } catch (error) {
      if (error instanceof Error && error.message === "capacity-exceeded") {
        throw new Error(
          "Not saved: the host could not send its answer. The version saved elsewhere may be too large for Sheets.",
          { cause: error }
        );
      }
      throw error;
    }
  }

  async create(text: string, signal: AbortSignal): Promise<string> {
    const created = (await this.#transport.request(
      "create",
      {
        content: text,
        mime: WORKBOOK_MIME,
        name: "Untitled workbook",
        path: "untitled.workbook.json",
        request: crypto.randomUUID(),
      },
      signal
    )) as { binding: string };
    return created.binding;
  }

  async createCopy(
    name: string,
    text: string,
    signal: AbortSignal
  ): Promise<SavedCopyResult> {
    const cleanName = name.trim() || "Workbook copy";
    const path = safeRelativePath(cleanName, WORKBOOK_MIME);
    const created = (await this.#transport.request(
      "create",
      {
        content: text,
        mime: WORKBOOK_MIME,
        name: cleanName,
        path,
        request: crypto.randomUUID(),
      },
      signal
    )) as CreatedArtifact;
    return {
      artifactId: created.artifactId,
      name: cleanName,
      path: created.path,
    };
  }

  async listReferences(
    signal: AbortSignal
  ): Promise<readonly ReferenceArtifactSummary[]> {
    const page = (await this.#transport.request(
      "files",
      {},
      signal
    )) as ArtifactListPage;
    return page.items.map((item) => ({
      artifactId: item.artifactId,
      mime: item.entry?.mime ?? item.type,
      name: item.name,
      path: item.entry?.path ?? null,
    }));
  }

  async readReference(
    artifactId: string,
    signal: AbortSignal
  ): Promise<ReferenceArtifactContent> {
    const first = (await this.#transport.request(
      "read",
      { artifactId, offset: 0 },
      signal
    )) as Chunk;
    const totalBytes = first.bytes ?? 0;
    if (totalBytes > WORKBOOK_MAX_BYTES) {
      throw new WorkbookError("This reference artifact is too large", {
        code: "too-large",
      });
    }
    const parts: Uint8Array[] = [];
    let chunk: Chunk = first;
    let offset = 0;
    for (;;) {
      const data = Uint8Array.from(atob(chunk.data), (c) => c.charCodeAt(0));
      parts.push(data);
      offset += data.length;
      if (chunk.next === null) {
        break;
      }
      if (chunk.next !== offset) {
        throw new Error("The reference artifact was read out of order");
      }
      chunk = (await this.#transport.request(
        "read",
        { artifactId, offset },
        signal
      )) as Chunk;
    }
    const combined = new Uint8Array(offset);
    let cursor = 0;
    for (const part of parts) {
      combined.set(part, cursor);
      cursor += part.length;
    }
    return {
      artifactId,
      mime: first.mime ?? null,
      name: artifactId,
      text: new TextDecoder().decode(combined),
    };
  }

  async *watch(
    binding: string,
    after: SavedBase,
    signal: AbortSignal
  ): AsyncIterable<WorkbookWatchUpdate> {
    let last = after;
    while (!signal.aborted) {
      try {
        for await (const event of this.#watchConnection(
          binding,
          last,
          signal
        )) {
          if (event.kind !== "unavailable" && event.contentId && event.entry) {
            last = { contentId: event.contentId, digest: event.entry.digest };
          }
          yield event;
          if (event.kind === "unavailable" && event.terminal) {
            return;
          }
        }
      } catch {
        if (signal.aborted) {
          return;
        }
      }
      if (!signal.aborted) {
        yield {
          kind: "unavailable",
          message: "Live updates are disconnected. Reconnecting…",
          terminal: false,
        };
      }
      await reconnect(signal);
    }
  }

  async *#watchConnection(
    binding: string,
    after: SavedBase,
    signal: AbortSignal
  ): AsyncIterable<WorkbookWatchUpdate> {
    const query = new URLSearchParams({
      binding,
      contentId: after.contentId,
      digest: after.digest,
    });
    const response = await this.#transport.watch(query, signal);
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status !== 401 && response.status !== 403) {
        throw new Error("Could not watch workbook");
      }
      yield {
        kind: "unavailable",
        message:
          "Live updates are unavailable: access was denied. Reopen the workbook after restoring access.",
        terminal: true,
      };
      return;
    }
    for await (const raw of serverSentEvents<
      WorkbookWatchUpdate | RelayEvent<WatchEvent>
    >(response, signal)) {
      const event = unwrapWatchFrame(raw);
      if (event === "complete") {
        return;
      }
      yield event;
      if (event.kind === "unavailable") {
        return;
      }
    }
  }

  async #readEntry(
    binding: string,
    bound: Bound,
    signal: AbortSignal
  ): Promise<Uint8Array | null> {
    const bytes = new Uint8Array(bound.entry.bytes);
    let offset = 0;
    for (;;) {
      const chunk = (await this.#transport.request(
        "read",
        { binding, offset },
        signal
      )) as Chunk;
      if (chunk.digest !== bound.entry.digest) {
        return null;
      }
      const data = Uint8Array.from(atob(chunk.data), (c) => c.charCodeAt(0));
      if (offset + data.length > bytes.length) {
        return null;
      }
      bytes.set(data, offset);
      offset += data.length;
      if (chunk.next === null) {
        return offset === bytes.length ? bytes : null;
      }
      if (chunk.next !== offset) {
        throw new Error("The workbook was read out of order");
      }
    }
  }
}

function reconnect(signal: AbortSignal): Promise<void> {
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
    const timer = setTimeout(done, 1000);
    signal.addEventListener("abort", done, { once: true });
  });
}
