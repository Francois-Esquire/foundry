import {
  FileCode2Icon,
  FileIcon,
  FileImageIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
} from "lucide-react";
import type { ComponentType } from "react";

export interface ArtifactKindInfo {
  readonly icon: ComponentType<{ className?: string }>;
  readonly label: string;
}

export const ARTIFACT_TYPE_PRESETS = [
  { label: "Markdown", mime: "text/markdown" },
  { label: "Plain text", mime: "text/plain" },
  { label: "JSON", mime: "application/json" },
  { label: "Workbook", mime: "application/vnd.foundry.workbook+json" },
  { label: "CSV", mime: "text/csv" },
] as const;

export function artifactKind(mime: string): ArtifactKindInfo {
  if (mime === "text/markdown") {
    return { icon: FileTextIcon, label: "Markdown" };
  }
  if (mime === "application/vnd.foundry.workbook+json" || mime === "text/csv") {
    return {
      icon: FileSpreadsheetIcon,
      label: mime === "text/csv" ? "CSV" : "Workbook",
    };
  }
  if (mime === "application/json") {
    return { icon: FileCode2Icon, label: "JSON" };
  }
  if (mime === "text/plain") {
    return { icon: FileTextIcon, label: "Text" };
  }
  if (mime.startsWith("image/")) {
    return { icon: FileImageIcon, label: "Image" };
  }
  return { icon: FileIcon, label: mime };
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
