import type { ArtifactLifecycleStatus, ContentState } from "@foundry/artifacts";

export interface ArtifactKindDefinition {
  readonly extension: string;
  readonly initialText?: string;
  readonly label: string;
  readonly mime: string;
}

export const ARTIFACT_KINDS: readonly ArtifactKindDefinition[] = [
  {
    extension: "md",
    initialText: "",
    label: "Markdown",
    mime: "text/markdown",
  },
  {
    extension: "txt",
    initialText: "",
    label: "Plain text",
    mime: "text/plain",
  },
  {
    extension: "json",
    initialText: "{}\n",
    label: "JSON",
    mime: "application/json",
  },
  {
    extension: "workbook.json",
    label: "Workbook",
    mime: "application/vnd.foundry.workbook+json",
  },
  {
    extension: "csv",
    initialText: "",
    label: "CSV",
    mime: "text/csv",
  },
] as const;

export function findArtifactKind(
  mime: string
): ArtifactKindDefinition | undefined {
  return ARTIFACT_KINDS.find((kind) => kind.mime === mime);
}

export interface ArtifactCursor {
  readonly createdAt: number;
  readonly id: string;
}

export interface ArtifactFileEntry {
  readonly bytes: number;
  readonly digest: string;
  readonly mime: string | null;
  readonly path: string;
}

export interface ArtifactVersionSummary {
  readonly createdAt: string;
  readonly digest: string;
  readonly id: string;
  readonly revision: number;
  readonly state: ContentState;
  readonly tag: string | null;
  readonly updatedAt: string;
}

export interface ArtifactItem {
  readonly byteLength: number | null;
  readonly contentId: string | null;
  readonly createdAt: string;
  readonly description: string | null;
  readonly digest: string | null;
  readonly entryPath: string | null;
  readonly fileCount: number;
  readonly hasThumbnail: boolean;
  readonly id: string;
  readonly name: string;
  readonly revision: number | null;
  readonly status: ArtifactLifecycleStatus;
  readonly type: string;
  readonly updatedAt: string;
}

export interface ArtifactDetails extends ArtifactItem {
  readonly files: readonly ArtifactFileEntry[];
  readonly versions: readonly ArtifactVersionSummary[];
}

export interface ArtifactListResult {
  readonly items: readonly ArtifactItem[];
  readonly nextCursor?: ArtifactCursor;
  readonly total?: number;
}

export interface ArtifactThumbnail {
  readonly dataUrl: string;
  readonly mime: string;
}

export interface ArtifactTextPreview {
  readonly bytes: number;
  readonly digest: string;
  readonly mime: string | null;
  readonly path: string;
  readonly text: string;
}

export type ArtifactWatchEvent =
  | { readonly type: "ready" }
  | { readonly ids: readonly string[]; readonly type: "changed" }
  | { readonly type: "resync" };
