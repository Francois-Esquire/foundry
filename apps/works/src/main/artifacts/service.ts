import {
  type ArtifactId,
  ArtifactNotFoundError,
  type ArtifactResolved,
  type ArtifactSubstrate,
  artifactIdSchema,
  type Content,
  type ContentSummary,
  InvalidArtifactInputError,
  rootPath,
} from "@foundry/artifacts";
import { toIsoString, toTimestamp } from "@foundry/lib/time";
import { MODULE_MIME } from "@foundry/modules";
import { AsyncIteratorClass } from "@orpc/server";
import type {
  ArtifactCursor,
  ArtifactDetails,
  ArtifactFileEntry,
  ArtifactItem,
  ArtifactListResult,
  ArtifactTextPreview,
  ArtifactThumbnail,
  ArtifactVersionSummary,
  ArtifactWatchEvent,
} from "~/shared/artifacts";

const MAX_PREVIEW_BYTES = 512 * 1024;
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;
const DEFAULT_LIST_LIMIT = 100;
const WATCH_SNAPSHOT_PAGE_SIZE = 200;

const SAFE_THUMBNAIL_MIMES = new Set([
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const DEFAULT_EXTENSIONS: Readonly<Record<string, string>> = {
  "application/json": "json",
  "application/vnd.foundry.workbook+json": "workbook.json",
  "text/csv": "csv",
  "text/markdown": "md",
  "text/plain": "txt",
};

const EXCLUDED_SYSTEM_TYPES = [MODULE_MIME] as const;

export interface ListWorksArtifactsInput {
  readonly cursor?: ArtifactCursor;
  readonly includeArchived?: boolean;
  readonly limit?: number;
  readonly query?: string;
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

export interface WatchWorksArtifactsOptions {
  readonly includeArchived?: boolean;
  readonly signal?: AbortSignal;
}

function parseId(raw: string): ArtifactId | null {
  const parsed = artifactIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function isUserArtifact(artifact: Pick<ArtifactResolved, "type">): boolean {
  return artifact.type !== MODULE_MIME;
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
  const extension = DEFAULT_EXTENSIONS[mime];
  if (extension === undefined || stem.endsWith(`.${extension}`)) {
    return stem;
  }
  return `${stem}.${extension}`;
}

function defaultInitialText(mime: string): string | undefined {
  if (mime === "application/json") {
    return "{}\n";
  }
  if (
    mime === "text/markdown" ||
    mime === "text/plain" ||
    mime === "text/csv"
  ) {
    return "";
  }
  return undefined;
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

export class WorksArtifacts {
  readonly #substrate: ArtifactSubstrate;

  constructor(substrate: ArtifactSubstrate) {
    this.#substrate = substrate;
  }

  get substrate(): ArtifactSubstrate {
    return this.#substrate;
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
      excludeTypes: EXCLUDED_SYSTEM_TYPES,
      ...(input.includeArchived === undefined
        ? {}
        : { includeArchived: input.includeArchived }),
      limit: input.limit ?? DEFAULT_LIST_LIMIT,
      ...(input.query === undefined ? {} : { query: input.query }),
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
    const resolved = await this.#resolveUserArtifact(id);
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
    const mime = input.mime.trim();
    if (name.length === 0) {
      throw new InvalidArtifactInputError(
        "name",
        "Artifact name must not be empty"
      );
    }
    if (mime.length === 0 || mime === MODULE_MIME) {
      throw new InvalidArtifactInputError(
        "mime",
        mime === MODULE_MIME
          ? "Module packages must be created through Modules"
          : "Artifact type must not be empty"
      );
    }
    const description = normalizeDescription(input.description);
    const initialText =
      input.text === undefined ? defaultInitialText(mime) : input.text;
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
    const details = await this.get(created);
    if (details === null) {
      throw new ArtifactNotFoundError(created);
    }
    return details;
  }

  async update(
    id: string,
    input: UpdateWorksArtifactInput
  ): Promise<ArtifactDetails> {
    const existing = await this.#requireUserArtifact(id);
    const nextName = input.name === undefined ? undefined : input.name.trim();
    if (nextName !== undefined && nextName.length === 0) {
      throw new InvalidArtifactInputError(
        "name",
        "Artifact name must not be empty"
      );
    }
    await this.#substrate.transaction(async (artifacts) => {
      if (nextName !== undefined && nextName !== existing.name) {
        await artifacts.rename(existing.id, nextName);
      }
      if (input.description !== undefined) {
        const nextDescription = normalizeDescription(input.description);
        await artifacts.patchArtifactMetadata(existing.id, {
          description: nextDescription,
        });
      }
    });
    const details = await this.get(existing.id);
    if (details === null) {
      throw new ArtifactNotFoundError(existing.id);
    }
    return details;
  }

  async archive(id: string): Promise<ArtifactDetails> {
    const existing = await this.#requireUserArtifact(id);
    await this.#substrate.archive(existing.id);
    const details = await this.get(existing.id);
    if (details === null) {
      throw new ArtifactNotFoundError(existing.id);
    }
    return details;
  }

  async unarchive(id: string): Promise<ArtifactDetails> {
    const existing = await this.#requireUserArtifact(id);
    await this.#substrate.unarchive(existing.id);
    const details = await this.get(existing.id);
    if (details === null) {
      throw new ArtifactNotFoundError(existing.id);
    }
    return details;
  }

  async delete(id: string): Promise<void> {
    const existing = await this.#requireUserArtifact(id);
    await this.#substrate.delete(existing.id);
  }

  async thumbnail(id: string): Promise<ArtifactThumbnail | null> {
    const resolved = await this.#resolveUserArtifact(id);
    if (resolved === null || resolved.contentId === null) {
      return null;
    }
    const thumb = await this.#substrate
      .readThumbnail(resolved.contentId)
      .catch(() => null);
    if (thumb === null) {
      return null;
    }
    const mime = thumb.mime?.toLowerCase() ?? "";
    if (
      !SAFE_THUMBNAIL_MIMES.has(mime) ||
      thumb.blob.byteLength === 0 ||
      thumb.blob.byteLength > MAX_THUMBNAIL_BYTES
    ) {
      return null;
    }
    return {
      dataUrl: `data:${mime};base64,${toBase64(thumb.blob)}`,
      mime,
    };
  }

  async readText(
    id: string,
    filePath?: string
  ): Promise<ArtifactTextPreview | null> {
    const resolved = await this.#resolveUserArtifact(id);
    if (resolved === null || resolved.content === null) {
      return null;
    }
    const targetPath = filePath ?? rootPath(resolved.content);
    if (targetPath === null || targetPath === undefined) {
      return null;
    }
    const node = Object.hasOwn(resolved.content.tree, targetPath)
      ? resolved.content.tree[targetPath]
      : undefined;
    if (node?.type !== "file") {
      return null;
    }
    if (node.bytes > MAX_PREVIEW_BYTES) {
      throw new InvalidArtifactInputError(
        "path",
        `File exceeds the ${String(MAX_PREVIEW_BYTES)} byte preview limit`
      );
    }
    const file = await this.#substrate.readFile(
      resolved.content.id,
      targetPath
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

  async watch(
    options: WatchWorksArtifactsOptions = {}
  ): Promise<AsyncIteratorClass<ArtifactWatchEvent, void>> {
    const includeArchived = options.includeArchived ?? false;
    const queue: ArtifactWatchEvent[] = [];
    const pendingChanges: ArtifactId[] = [];
    let initialized = false;
    let wake: (() => void) | undefined;
    let ended = false;
    const push = (event: ArtifactWatchEvent) => {
      if (ended) {
        return;
      }
      queue.push(event);
      wake?.();
    };
    const emitChange = async (artifactId: ArtifactId) => {
      if (ended) {
        return;
      }
      const resolved = await this.#substrate.get(artifactId).catch(() => null);
      if (resolved !== null && !isUserArtifact(resolved)) {
        return;
      }
      const visible =
        resolved !== null &&
        (includeArchived || resolved.status !== "archived");
      push({
        id: artifactId,
        item: visible ? summarize(resolved) : null,
        type: "changed",
      });
    };
    const stopObserving = this.#substrate.observe((artifactId) => {
      if (ended) {
        return;
      }
      if (!initialized) {
        pendingChanges.push(artifactId);
        return;
      }
      emitChange(artifactId).catch(() => undefined);
    });
    const end = () => {
      ended = true;
      stopObserving();
      wake?.();
    };
    options.signal?.addEventListener("abort", end, { once: true });
    if (options.signal?.aborted) {
      end();
    } else {
      const items = await this.#collectAll(includeArchived);
      initialized = true;
      push({ items, type: "snapshot" });
      for (const artifactId of pendingChanges.splice(0)) {
        await emitChange(artifactId);
      }
    }
    return new AsyncIteratorClass<ArtifactWatchEvent, void>(
      async () => {
        while (queue.length === 0 && !ended) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
        }
        const next = queue.shift();
        return next === undefined
          ? { done: true, value: undefined }
          : { done: false, value: next };
      },
      async () => {
        end();
        options.signal?.removeEventListener("abort", end);
      }
    );
  }

  async #collectAll(includeArchived: boolean): Promise<ArtifactItem[]> {
    const items: ArtifactItem[] = [];
    let cursor: ArtifactCursor | undefined;
    for (;;) {
      const page = await this.list({
        ...(cursor === undefined ? {} : { cursor }),
        includeArchived,
        limit: WATCH_SNAPSHOT_PAGE_SIZE,
      });
      items.push(...page.items);
      if (page.nextCursor === undefined) {
        break;
      }
      cursor = page.nextCursor;
    }
    return items;
  }

  async #resolveUserArtifact(raw: string): Promise<ArtifactResolved | null> {
    const id = parseId(raw);
    if (id === null) {
      return null;
    }
    const resolved = await this.#substrate.get(id);
    if (resolved === null || !isUserArtifact(resolved)) {
      return null;
    }
    return resolved;
  }

  async #requireUserArtifact(raw: string): Promise<ArtifactResolved> {
    const resolved = await this.#resolveUserArtifact(raw);
    if (resolved === null) {
      throw new ArtifactNotFoundError(raw as ArtifactId);
    }
    return resolved;
  }
}
