import {
  type ArtifactId,
  type ArtifactLifecycleStatus,
  ArtifactNotFoundError,
  type ArtifactResolved,
  type ArtifactSubstrate,
  artifactIdSchema,
  type Content,
  type ContentId,
  type ContentSummary,
  InvalidArtifactInputError,
  rootPath,
} from "@foundry/artifacts";
import { toIsoString, toTimestamp } from "@foundry/lib/time";
import { AsyncIteratorClass } from "@orpc/server";
import {
  type ArtifactCursor,
  type ArtifactDetails,
  type ArtifactFileEntry,
  type ArtifactItem,
  type ArtifactListResult,
  type ArtifactTextPreview,
  type ArtifactThumbnail,
  type ArtifactVersionSummary,
  type ArtifactWatchEvent,
  findArtifactKind,
} from "~/shared/artifacts";

const MAX_PREVIEW_BYTES = 512 * 1024;
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;
const DEFAULT_LIST_LIMIT = 50;
const MAX_COALESCED_WATCH_IDS = 200;

const SAFE_THUMBNAIL_MIMES = new Set([
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export interface ListWorksArtifactsInput {
  readonly cursor?: ArtifactCursor;
  readonly includeArchived?: boolean;
  readonly limit?: number;
  readonly query?: string;
  readonly status?: ArtifactLifecycleStatus;
  readonly type?: string;
}

export interface CreateWorksArtifactInput {
  readonly description?: string;
  readonly filename?: string;
  readonly mime: string;
  readonly name: string;
  readonly text?: string;
}

export interface UpdateWorksArtifactInput {
  readonly description?: string | null;
  readonly name?: string;
}

function parseId(raw: string): ArtifactId | null {
  const parsed = artifactIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function fileEntriesOf(content: Content | null): ArtifactFileEntry[] {
  if (content === null) {
    return [];
  }
  const entries: ArtifactFileEntry[] = [];
  for (const [entryPath, node] of Object.entries(content.tree)) {
    if (node.type === "file") {
      entries.push({
        bytes: node.bytes,
        digest: node.digest,
        mime: node.mime,
        path: entryPath,
      });
    }
  }
  entries.sort((left, right) => left.path.localeCompare(right.path));
  return entries;
}

function descriptionOf(artifact: ArtifactResolved): string | null {
  const value = artifact.metadata.description;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function summarize(artifact: ArtifactResolved): ArtifactItem {
  const { content } = artifact;
  const files = fileEntriesOf(content);
  const byteLength =
    content === null
      ? null
      : files.reduce((total, entry) => total + entry.bytes, 0);
  const entryPath = content === null ? null : (rootPath(content) ?? null);
  const thumbnailPath = content?.metadata.thumbnail;
  const hasThumbnail =
    typeof thumbnailPath === "string" &&
    content !== null &&
    Object.hasOwn(content.tree, thumbnailPath) &&
    content.tree[thumbnailPath]?.type === "file";
  return {
    byteLength,
    contentId: artifact.contentId,
    createdAt: toIsoString(artifact.createdAt),
    description: descriptionOf(artifact),
    digest: content?.digest ?? null,
    entryPath,
    fileCount: files.length,
    hasThumbnail,
    id: artifact.id,
    name: artifact.name,
    revision: content?.revision ?? null,
    status: artifact.status,
    type: artifact.type,
    updatedAt: toIsoString(artifact.updatedAt),
  };
}

function summarizeVersion(content: ContentSummary): ArtifactVersionSummary {
  return {
    createdAt: toIsoString(content.createdAt),
    digest: content.digest,
    id: content.id,
    revision: content.revision,
    state: content.state,
    tag: content.tag,
    updatedAt: toIsoString(content.updatedAt),
  };
}

function defaultFilename(name: string, mime: string): string {
  const stem =
    name
      .trim()
      .toLowerCase()
      .replaceAll(/[^a-z0-9._-]+/gu, "-")
      .replaceAll(/^-+|-+$/gu, "") || "artifact";
  const extension = findArtifactKind(mime)?.extension;
  if (extension === undefined || stem.endsWith(`.${extension}`)) {
    return stem;
  }
  return `${stem}.${extension}`;
}

function normalizeDescription(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function isLikelyBinary(bytes: Uint8Array): boolean {
  const sampleLength = Math.min(bytes.byteLength, 8192);
  for (let index = 0; index < sampleLength; index += 1) {
    if (bytes[index] === 0) {
      return true;
    }
  }
  return false;
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    "base64"
  );
}

async function readBoundedFile(
  substrate: ArtifactSubstrate,
  contentId: ContentId,
  filePath: string,
  maxBytes: number,
  options: {
    readonly allowedMimes?: ReadonlySet<string>;
    readonly throwOnOversize: boolean;
  }
): Promise<{
  readonly blob: Uint8Array;
  readonly bytes: number;
  readonly digest: string;
  readonly mime: string | null;
} | null> {
  const range = await substrate.readFileRange(contentId, filePath, {
    end: maxBytes,
    start: 0,
  });
  if (range === null) {
    return null;
  }
  const mime = range.mime?.toLowerCase() ?? null;
  if (
    options.allowedMimes !== undefined &&
    (mime === null || !options.allowedMimes.has(mime))
  ) {
    await drainQuietly(range.body);
    return null;
  }
  if (range.bytes > maxBytes) {
    await drainQuietly(range.body);
    if (options.throwOnOversize) {
      throw new InvalidArtifactInputError(
        "path",
        `File exceeds the ${String(maxBytes)} byte limit`
      );
    }
    return null;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of range.body) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      if (options.throwOnOversize) {
        throw new InvalidArtifactInputError(
          "path",
          `File exceeds the ${String(maxBytes)} byte limit`
        );
      }
      return null;
    }
    chunks.push(chunk);
  }
  const blob = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    blob.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    blob,
    bytes: range.bytes,
    digest: range.digest,
    mime: range.mime,
  };
}

async function drainQuietly(body: AsyncIterable<Uint8Array>): Promise<void> {
  const iterator = body[Symbol.asyncIterator]();
  const closing = iterator.return?.();
  if (closing !== undefined) {
    await closing.catch(() => undefined);
  }
}

export class WorksArtifacts {
  readonly #substrate: ArtifactSubstrate;

  constructor(substrate: ArtifactSubstrate) {
    this.#substrate = substrate;
  }

  async list(input: ListWorksArtifactsInput = {}): Promise<ArtifactListResult> {
    const page = await this.#substrate.list({
      ...(input.cursor === undefined
        ? {}
        : {
            cursor: {
              createdAt: toTimestamp(input.cursor.createdAt),
              id: artifactIdSchema.parse(input.cursor.id),
            },
          }),
      ...(input.includeArchived === undefined
        ? {}
        : { includeArchived: input.includeArchived }),
      limit: input.limit ?? DEFAULT_LIST_LIMIT,
      ...(input.query === undefined ? {} : { query: input.query }),
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.type === undefined ? {} : { type: input.type }),
    });
    return {
      items: page.items.map(summarize),
      ...(page.nextCursor === undefined
        ? {}
        : {
            nextCursor: {
              createdAt: Number(page.nextCursor.createdAt),
              id: page.nextCursor.id,
            },
          }),
      ...(page.total === undefined ? {} : { total: page.total }),
    };
  }

  async get(id: string): Promise<ArtifactDetails | null> {
    const parsed = parseId(id);
    if (parsed === null) {
      return null;
    }
    const resolved = await this.#substrate.get(parsed);
    if (resolved === null) {
      return null;
    }
    const versions = await this.#substrate.listContents(resolved.id);
    return {
      ...summarize(resolved),
      files: fileEntriesOf(resolved.content),
      versions: [...versions]
        .sort((left, right) => right.revision - left.revision)
        .map(summarizeVersion),
    };
  }

  async create(input: CreateWorksArtifactInput): Promise<ArtifactDetails> {
    const name = input.name.trim();
    const mime = input.mime.trim().toLowerCase();
    if (name.length === 0) {
      throw new InvalidArtifactInputError(
        "name",
        "Artifact name must not be empty"
      );
    }
    if (mime.length === 0) {
      throw new InvalidArtifactInputError(
        "mime",
        "Artifact type must not be empty"
      );
    }
    const description = normalizeDescription(input.description);
    const initialText =
      input.text === undefined
        ? findArtifactKind(mime)?.initialText
        : input.text;
    const entryPath =
      initialText === undefined
        ? undefined
        : input.filename?.trim() || defaultFilename(name, mime);

    const created = await this.#substrate.transaction(async (artifacts) => {
      const artifact = await artifacts.create({
        ...(entryPath === undefined || initialText === undefined
          ? {}
          : {
              entries: {
                [entryPath]: {
                  bytes: initialText,
                  mime,
                },
              },
              metadata: { entry: entryPath },
            }),
        name,
        type: mime,
      });
      if (description !== null) {
        await artifacts.patchArtifactMetadata(artifact.id, { description });
      }
      return artifact.id;
    });
    return await this.#requireDetails(created);
  }

  async update(
    id: string,
    input: UpdateWorksArtifactInput
  ): Promise<ArtifactDetails> {
    const parsed = this.#requireId(id);
    const nextName = input.name === undefined ? undefined : input.name.trim();
    if (nextName !== undefined && nextName.length === 0) {
      throw new InvalidArtifactInputError(
        "name",
        "Artifact name must not be empty"
      );
    }
    await this.#substrate.transaction(async (artifacts) => {
      const current = await artifacts.get(parsed);
      if (current === null) {
        throw new ArtifactNotFoundError(parsed);
      }
      if (nextName !== undefined) {
        await artifacts.rename(parsed, nextName);
      }
      if (input.description !== undefined) {
        await artifacts.patchArtifactMetadata(parsed, {
          description: normalizeDescription(input.description),
        });
      }
    });
    return await this.#requireDetails(parsed);
  }

  async archive(id: string): Promise<ArtifactDetails> {
    const parsed = this.#requireId(id);
    await this.#substrate.archive(parsed);
    return await this.#requireDetails(parsed);
  }

  async unarchive(id: string): Promise<ArtifactDetails> {
    const parsed = this.#requireId(id);
    await this.#substrate.unarchive(parsed);
    return await this.#requireDetails(parsed);
  }

  async delete(id: string): Promise<void> {
    const parsed = this.#requireId(id);
    await this.#substrate.delete(parsed);
  }

  async thumbnail(id: string): Promise<ArtifactThumbnail | null> {
    const parsed = parseId(id);
    if (parsed === null) {
      return null;
    }
    const resolved = await this.#substrate.get(parsed);
    const thumbnailPath = resolved?.content?.metadata.thumbnail;
    if (
      resolved === null ||
      resolved.content === null ||
      typeof thumbnailPath !== "string"
    ) {
      return null;
    }
    const file = await readBoundedFile(
      this.#substrate,
      resolved.content.id,
      thumbnailPath,
      MAX_THUMBNAIL_BYTES,
      { allowedMimes: SAFE_THUMBNAIL_MIMES, throwOnOversize: false }
    ).catch(() => null);
    if (file === null || file.blob.byteLength === 0 || file.mime === null) {
      return null;
    }
    const mime = file.mime.toLowerCase();
    return {
      dataUrl: `data:${mime};base64,${toBase64(file.blob)}`,
      mime,
    };
  }

  async readText(
    id: string,
    filePath?: string
  ): Promise<ArtifactTextPreview | null> {
    const parsed = parseId(id);
    if (parsed === null) {
      return null;
    }
    const resolved = await this.#substrate.get(parsed);
    if (resolved === null || resolved.content === null) {
      return null;
    }
    const targetPath = filePath ?? rootPath(resolved.content);
    if (targetPath === null || targetPath === undefined) {
      return null;
    }
    const file = await readBoundedFile(
      this.#substrate,
      resolved.content.id,
      targetPath,
      MAX_PREVIEW_BYTES,
      { throwOnOversize: true }
    );
    if (file === null) {
      return null;
    }
    if (isLikelyBinary(file.blob)) {
      throw new InvalidArtifactInputError(
        "path",
        "Binary file cannot be previewed as text"
      );
    }
    return {
      bytes: file.bytes,
      digest: file.digest,
      mime: file.mime,
      path: targetPath,
      text: new TextDecoder("utf-8", { fatal: false }).decode(file.blob),
    };
  }

  watch(signal?: AbortSignal): AsyncIteratorClass<ArtifactWatchEvent, void> {
    let readyPending = true;
    let resyncPending = false;
    const pendingIds = new Set<string>();
    let wake: (() => void) | undefined;
    let ended = false;

    const notify = () => {
      wake?.();
      wake = undefined;
    };

    const stopObserving = this.#substrate.observe((artifactId) => {
      if (ended || resyncPending) {
        return;
      }
      if (pendingIds.size >= MAX_COALESCED_WATCH_IDS) {
        pendingIds.clear();
        resyncPending = true;
      } else {
        pendingIds.add(artifactId);
      }
      notify();
    });

    const end = () => {
      if (ended) {
        return;
      }
      ended = true;
      pendingIds.clear();
      stopObserving();
      signal?.removeEventListener("abort", end);
      notify();
    };

    signal?.addEventListener("abort", end, { once: true });
    if (signal?.aborted) {
      end();
    }

    const nextEvent = (): ArtifactWatchEvent | undefined => {
      if (readyPending) {
        readyPending = false;
        return { type: "ready" };
      }
      if (resyncPending) {
        resyncPending = false;
        pendingIds.clear();
        return { type: "resync" };
      }
      if (pendingIds.size > 0) {
        const ids = [...pendingIds];
        pendingIds.clear();
        return { ids, type: "changed" };
      }
      return undefined;
    };

    return new AsyncIteratorClass<ArtifactWatchEvent, void>(
      async () => {
        for (;;) {
          if (ended) {
            return { done: true, value: undefined };
          }
          const event = nextEvent();
          if (event !== undefined) {
            return { done: false, value: event };
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
      () => {
        end();
        return Promise.resolve();
      }
    );
  }

  #requireId(raw: string): ArtifactId {
    const parsed = parseId(raw);
    if (parsed === null) {
      throw new ArtifactNotFoundError(raw as ArtifactId);
    }
    return parsed;
  }

  async #requireDetails(id: ArtifactId): Promise<ArtifactDetails> {
    const details = await this.get(id);
    if (details === null) {
      throw new ArtifactNotFoundError(id);
    }
    return details;
  }
}
