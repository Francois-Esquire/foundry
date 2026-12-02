import {
  FileCode2Icon,
  FileIcon,
  FileImageIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
} from "lucide-react";
import type { ComponentType } from "react";
import { findArtifactKind } from "~/shared/artifacts";

export interface ArtifactKindInfo {
  readonly icon: ComponentType<{ className?: string }>;
  readonly label: string;
}

export function artifactKind(mime: string): ArtifactKindInfo {
  const known = findArtifactKind(mime);
  if (mime === "text/markdown" || mime === "text/plain") {
    return { icon: FileTextIcon, label: known?.label ?? mime };
  }
  if (mime === "application/vnd.foundry.workbook+json" || mime === "text/csv") {
    return { icon: FileSpreadsheetIcon, label: known?.label ?? mime };
  }
  if (mime === "application/json") {
    return { icon: FileCode2Icon, label: known?.label ?? mime };
  }
  if (mime.startsWith("image/")) {
    return { icon: FileImageIcon, label: "Image" };
  }
  return { icon: FileIcon, label: known?.label ?? mime };
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null) {
    return "No content";
  }
  if (bytes < 1024) {
    return `${String(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
