import type { SaveAnswer, SavedBase, WatchEvent } from "./draft";

export type ReceiptEvidence = "recorded" | "recovery-required";

export interface ArtifactEntrySummary {
  readonly bytes: number;
  readonly digest: string;
  readonly mime: string | null;
  readonly path: string;
}

export interface BoundArtifact {
  readonly artifactId: string;
  readonly binding: string;
  readonly contentId: string;
  readonly entry: ArtifactEntrySummary;
  readonly mode: "read" | "write";
  readonly name: string;
  readonly updatedAt: string;
}

export type ArtifactTarget =
  | { readonly binding: string }
  | { readonly artifactId: string; readonly path?: string };

export interface ReadEntryResult {
  readonly bytes: Uint8Array;
  readonly digest: string;
  readonly mime: string | null;
  readonly text: string;
}

export interface BoundEntrySnapshot {
  readonly base: SavedBase;
  readonly bound: BoundArtifact;
  readonly bytes: Uint8Array;
  readonly mime: string | null;
  readonly text: string;
}

export interface BoundEntryReadOptions {
  readonly maxBytes?: number;
  readonly refresh?: boolean;
  readonly signal?: AbortSignal;
}

export interface SaveEntryInput {
  readonly expectedContentId?: string;
  readonly expectedDigest: string;
  readonly request?: string;
  readonly retentionKey?: string;
  readonly retry?: boolean;
  readonly target: ArtifactTarget;
  readonly text: string;
}

export interface CreateArtifactInput {
  readonly content: string;
  readonly encoding?: "base64" | "utf8";
  readonly mime: string;
  readonly name: string;
  readonly path?: string;
  readonly request?: string;
  readonly retentionKey?: string;
}

export interface CreatedArtifact {
  readonly artifactId: string;
  readonly binding: string | null;
  readonly bytes: number;
  readonly contentId: string;
  readonly digest: string;
  readonly evidence: ReceiptEvidence;
  readonly mode: "write";
  readonly path: string;
  readonly retried: boolean;
  readonly updatedAt: string;
}

export interface ArtifactListItem {
  readonly artifactId: string;
  readonly contentId: string | null;
  readonly entry: ArtifactEntrySummary | null;
  readonly name: string;
  readonly type: string;
  readonly updatedAt: string;
}

export interface ArtifactListPage {
  readonly items: readonly ArtifactListItem[];
  readonly next: string | null;
}

export type ArtifactWatchUpdate =
  | WatchEvent
  | {
      readonly code?: string;
      readonly kind: "unavailable";
      readonly message: string;
      readonly terminal: boolean;
    };

export interface ArtifactEntryClientOptions {
  readonly aliases?: {
    readonly binding?: string;
    readonly create?: string;
    readonly list?: string;
    readonly read?: string;
    readonly save?: string;
  };
  readonly maxReadAttempts?: number;
  readonly maxReadBytes?: number;
  readonly reconnectDelay?: (signal: AbortSignal) => Promise<void>;
}

export interface ArtifactWatchOptions {
  readonly reconnectDelay?: (signal: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
}

export interface ArtifactEntryClient {
  clearRetainedRequest(key?: string): void;
  create(
    input: CreateArtifactInput,
    signal?: AbortSignal
  ): Promise<CreatedArtifact>;
  getRetainedRequest(key: string): string | undefined;
  list(cursor?: string, signal?: AbortSignal): Promise<ArtifactListPage>;
  openBoundEntry(
    binding: string,
    options?: BoundEntryReadOptions
  ): Promise<BoundEntrySnapshot>;
  readAll(
    target: ArtifactTarget,
    options?: { readonly maxBytes?: number; readonly signal?: AbortSignal }
  ): Promise<ReadEntryResult>;
  reloadBoundEntry(
    binding: string,
    expectedContentId?: string,
    options?: BoundEntryReadOptions
  ): Promise<BoundEntrySnapshot>;
  resolveBinding(
    binding: string,
    options?: { readonly refresh?: boolean; readonly signal?: AbortSignal }
  ): Promise<BoundArtifact>;
  save(input: SaveEntryInput, signal?: AbortSignal): Promise<SaveAnswer>;
  watch(
    target: ArtifactTarget,
    after: SavedBase | null,
    onEvent: (event: ArtifactWatchUpdate) => void,
    options: ArtifactWatchOptions
  ): Promise<void>;
}

const NON_SLUG_CHARS = /[^a-z0-9]+/g;
const EDGE_HYPHENS = /^-+|-+$/g;
const LEADING_DOTS = /^\.+/;
const EXTENSION_CHARS = /[^a-z0-9.]/g;

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "application/json": ".json",
  "application/vnd.foundry.workbook+json": ".workbook.json",
  "text/csv": ".csv",
  "text/markdown": ".md",
  "text/plain": ".txt",
};

function normalizeExtension(mimeOrExtension?: string): string {
  if (!mimeOrExtension) {
    return ".txt";
  }
  const lower = mimeOrExtension.trim().toLowerCase();
  const known = MIME_EXTENSIONS[lower];
  if (known) {
    return known;
  }
  if (lower.includes("/")) {
    return ".txt";
  }
  const cleaned = lower
    .replace(LEADING_DOTS, "")
    .replace(EXTENSION_CHARS, "")
    .replace(/\.{2,}/g, ".");
  return cleaned.length > 0 ? `.${cleaned}` : ".txt";
}

export function safeRelativePath(
  name: string,
  mimeOrExtension?: string
): string {
  const ext = normalizeExtension(mimeOrExtension);
  const withoutExt = name.toLowerCase().endsWith(ext)
    ? name.slice(0, -ext.length)
    : name;
  const slug = withoutExt
    .toLowerCase()
    .replace(NON_SLUG_CHARS, "-")
    .replace(EDGE_HYPHENS, "")
    .slice(0, 80)
    .replace(EDGE_HYPHENS, "");
  return `${slug || "untitled"}${ext}`;
}
