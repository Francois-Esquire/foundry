import type { SaveAnswer, SavedBase, WatchEvent } from "../draft";

export interface OpenWorkbook {
  readonly base: SavedBase;
  readonly name: string;
  readonly text: string;
  readonly writable: boolean;
}

export interface WatchUnavailable {
  readonly kind: "unavailable";
  readonly message: string;
  readonly terminal: boolean;
}

export type WorkbookWatchUpdate = WatchEvent | WatchUnavailable;

export interface ReferenceArtifactSummary {
  readonly artifactId: string;
  readonly mime: string | null;
  readonly name: string;
  readonly path: string | null;
}

export interface ReferenceArtifactContent {
  readonly artifactId: string;
  readonly mime: string | null;
  readonly name: string;
  readonly text: string;
}

export interface SavedCopyResult {
  readonly artifactId: string;
  readonly name: string;
  readonly path: string;
}

export interface ReadWorkbookOptions {
  readonly expectedContentId?: string;
  readonly refresh?: boolean;
}

export interface SaveWorkbookOptions {
  readonly request?: string;
  readonly retry?: boolean;
}

export interface CreateWorkbookOptions {
  readonly request?: string;
}

export interface WorkbookHost {
  create(
    text: string,
    signal: AbortSignal,
    options?: CreateWorkbookOptions
  ): Promise<string>;
  createCopy?(
    name: string,
    text: string,
    signal: AbortSignal,
    options?: CreateWorkbookOptions
  ): Promise<SavedCopyResult>;
  listReferences?(
    signal: AbortSignal
  ): Promise<readonly ReferenceArtifactSummary[]>;
  read(
    binding: string,
    signal: AbortSignal,
    options?: ReadWorkbookOptions
  ): Promise<OpenWorkbook>;
  readReference?(
    artifactId: string,
    signal: AbortSignal
  ): Promise<ReferenceArtifactContent>;
  save(
    binding: string,
    digest: string,
    text: string,
    signal: AbortSignal,
    expectedContentId?: string,
    options?: SaveWorkbookOptions
  ): Promise<SaveAnswer>;
  watch(
    binding: string,
    after: SavedBase,
    signal: AbortSignal
  ): AsyncIterable<WorkbookWatchUpdate>;
}
